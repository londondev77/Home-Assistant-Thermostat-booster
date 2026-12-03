"""Thermostat Boost integration."""

from __future__ import annotations

import asyncio
from datetime import timedelta
import logging

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.const import (
    Platform,
    STATE_UNAVAILABLE,
    STATE_UNKNOWN,
    UnitOfTemperature,
)
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType
from .boost_actions import (
    async_clear_scheduler_snapshot,
    async_clear_target_temperature_snapshot,
    async_finish_boost_for_entry,
    async_unregister_external_temperature_monitor,
)
from .frontend import JSModuleRegistration
from .const import (
    CONF_CALL_FOR_HEAT_ENABLED,
    CONF_ENTRY_TYPE,
    CONF_THERMOSTAT,
    CONF_TRACK_ON_DEVICE_CHANGES,
    DOMAIN,
    DURATION_OPTION_NONE,
    DURATION_OPTIONS,
    ENTRY_TYPE_AGGREGATE,
    ENTRY_TYPE_THERMOSTAT,
    EVENT_TIMER_FINISHED,
    SERVICE_FINISH_BOOST,
    SERVICE_START_BOOST,
    UNIQUE_ID_BOOST_FINISH,
    UNIQUE_ID_TIME_SELECTOR,
)
from .entity_base import ThermostatEntryData, get_thermostat_entry_data, get_thermostat_name
from .timer_manager import async_get_timer_registry

_LOGGER = logging.getLogger(__name__)

# This integration is only ever set up from the UI (config_flow: true) - it
# has no YAML options of its own. Declaring this is required by hassfest for
# any integration with an async_setup function, and gives a user who adds
# "thermostat_boost:" to configuration.yaml anyway a clear error/repair issue
# pointing them at Settings -> Devices & Services, instead of either being
# silently ignored or crashing.
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

THERMOSTAT_PLATFORMS: list[Platform] = [
    Platform.SWITCH,
    Platform.NUMBER,
    Platform.SELECT,
    Platform.SENSOR,
    Platform.BINARY_SENSOR,
]

AGGREGATE_PLATFORMS: list[Platform] = [
    Platform.BINARY_SENSOR,
    Platform.NUMBER,
    Platform.SELECT,
]

_AGGREGATE_DEVICE_IDENTIFIER = "call_for_heat_aggregate"
_DELETE_CALL_FOR_HEAT_BLOCKED_MESSAGE = (
    "You are not able to delete Call for Heat manually. "
    "It will be automatically deleted if you remove all thermostats added to "
    "Thermostat Boost."
)

_PICKER_STORAGE_VERSION = 1
_PICKER_STORAGE_KEY = f"{DOMAIN}.picker_selection"
_PICKER_WS_GET = f"{DOMAIN}/picker/get_selection"
_PICKER_WS_SET = f"{DOMAIN}/picker/set_selection"
_PICKER_WS_ENSURE_KNOWN = f"{DOMAIN}/picker/ensure_known_devices"
_PICKER_WS_REGISTERED = "picker_ws_registered"
_PICKER_DEFAULT_SCOPE_ID = "default"


def _normalize_picker_scope_id(scope_id: str | None) -> str:
    if not isinstance(scope_id, str):
        return _PICKER_DEFAULT_SCOPE_ID
    trimmed = scope_id.strip()
    if not trimmed:
        return _PICKER_DEFAULT_SCOPE_ID
    cleaned = "".join(
        char if (char.isalnum() or char in {"_", "-"}) else "_"
        for char in trimmed
    )
    cleaned = cleaned[:64].strip("_")
    return cleaned or _PICKER_DEFAULT_SCOPE_ID


def _get_picker_store(hass: HomeAssistant) -> Store:
    domain_data = hass.data.setdefault(DOMAIN, {})
    store = domain_data.get("picker_store")
    if store is None:
        store = Store(hass, _PICKER_STORAGE_VERSION, _PICKER_STORAGE_KEY)
        domain_data["picker_store"] = store
    return store


async def _async_get_picker_data(hass: HomeAssistant) -> dict:
    domain_data = hass.data.setdefault(DOMAIN, {})
    data = domain_data.get("picker_data")
    if data is None:
        store = _get_picker_store(hass)
        data = await store.async_load() or {}
        domain_data["picker_data"] = data
    return data


async def _async_save_picker_data(hass: HomeAssistant, data: dict) -> None:
    store = _get_picker_store(hass)
    await store.async_save(data)
    hass.data.setdefault(DOMAIN, {})["picker_data"] = data


def _async_register_picker_ws(hass: HomeAssistant) -> None:
    domain_data = hass.data.setdefault(DOMAIN, {})
    if domain_data.get(_PICKER_WS_REGISTERED):
        return
    websocket_api.async_register_command(hass, _ws_get_picker_selection)
    websocket_api.async_register_command(hass, _ws_set_picker_selection)
    websocket_api.async_register_command(hass, _ws_ensure_known_devices)
    domain_data[_PICKER_WS_REGISTERED] = True


_KNOWN_DEVICES_STORAGE_VERSION = 1
_KNOWN_DEVICES_STORAGE_KEY = f"{DOMAIN}.known_devices"


def _get_known_devices_store(hass: HomeAssistant) -> Store:
    domain_data = hass.data.setdefault(DOMAIN, {})
    store = domain_data.get("known_devices_store")
    if store is None:
        store = Store(hass, _KNOWN_DEVICES_STORAGE_VERSION, _KNOWN_DEVICES_STORAGE_KEY)
        domain_data["known_devices_store"] = store
    return store


async def _async_ensure_known_devices_baseline(hass: HomeAssistant) -> set[str]:
    """Return the frozen, one-time baseline of "already known" device ids.

    Captured exactly once - the first time this version of the integration
    runs - from every thermostat device configured AT THAT MOMENT. This is a
    backend-driven snapshot (triggered by integration setup, not by any
    dashboard card loading), so it can't race against a thermostat being
    added around the same time a card happens to first call the matching
    websocket command. A device id outside this frozen set is one added
    after the baseline was captured, and multi-thermostat cards default such
    a device to hidden until the user explicitly enables it via the card
    editor (which then stores an explicit, permanent visibility entry in
    that card's own config, independent of this baseline).
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    cached = domain_data.get("known_device_ids")
    if cached is not None:
        return cached

    store = _get_known_devices_store(hass)
    data = await store.async_load()
    if isinstance(data, dict) and isinstance(data.get("device_ids"), list):
        known = {
            device_id for device_id in data["device_ids"] if isinstance(device_id, str)
        }
    else:
        device_reg = dr.async_get(hass)
        known = set()
        for config_entry in hass.config_entries.async_entries(DOMAIN):
            if (
                config_entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
                != ENTRY_TYPE_THERMOSTAT
            ):
                continue
            for device_entry in dr.async_entries_for_config_entry(
                device_reg, config_entry.entry_id
            ):
                known.add(device_entry.id)
        await store.async_save({"device_ids": sorted(known)})

    domain_data["known_device_ids"] = known
    return known


@websocket_api.websocket_command(
    {
        vol.Required("type"): _PICKER_WS_ENSURE_KNOWN,
        vol.Optional("scope_id"): str,
        vol.Optional("device_ids"): [str],
    }
)
@websocket_api.async_response
async def _ws_ensure_known_devices(hass: HomeAssistant, connection, msg) -> None:
    """Return the global, one-time "known devices" baseline.

    scope_id/device_ids are accepted for backward compatibility with older
    card builds but no longer influence the result - see
    _async_ensure_known_devices_baseline for why the baseline must be global
    and backend-driven rather than per-card and card-triggered.
    """
    known = await _async_ensure_known_devices_baseline(hass)
    connection.send_result(msg["id"], {"known_device_ids": sorted(known)})


@websocket_api.websocket_command(
    {
        vol.Required("type"): _PICKER_WS_GET,
        vol.Optional("user_id"): str,  # accepted but ignored - see handler
        vol.Optional("scope_id"): str,
    }
)
@websocket_api.async_response
async def _ws_get_picker_selection(hass: HomeAssistant, connection, msg) -> None:
    # Security: user_id is NEVER taken from the client. A client-supplied
    # user_id would let any authenticated user read another user's saved
    # picker selection just by passing their id. The only trustworthy source
    # for "which user is this" is the authenticated websocket connection
    # itself. A legacy "user_id" field sent by an older card build is
    # silently ignored (not validated against) rather than rejected, so old
    # clients keep working - they just transparently get their own data.
    if not connection.user:
        connection.send_error(msg["id"], "no_user", "User not available")
        return
    user_id = connection.user.id

    scope_id = _normalize_picker_scope_id(msg.get("scope_id"))
    data = await _async_get_picker_data(hass)
    users = data.get("users")
    selection = {}
    if isinstance(users, dict):
        entry = users.get(user_id)
        if isinstance(entry, dict):
            scopes = entry.get("scopes")
            if isinstance(scopes, dict):
                scope_entry = scopes.get(scope_id)
                if isinstance(scope_entry, dict):
                    selection = scope_entry.get("selection") or {}
            if (
                scope_id == _PICKER_DEFAULT_SCOPE_ID
                and (not isinstance(selection, dict) or not selection)
            ):
                selection = entry.get("selection") or {}
    if not isinstance(selection, dict):
        selection = {}

    connection.send_result(msg["id"], {"selection": selection})


@websocket_api.websocket_command(
    {
        vol.Required("type"): _PICKER_WS_SET,
        vol.Optional("user_id"): str,  # accepted but ignored - see handler
        vol.Optional("scope_id"): str,
        vol.Required("selection"): dict,
    }
)
@websocket_api.async_response
async def _ws_set_picker_selection(hass: HomeAssistant, connection, msg) -> None:
    # Security: see _ws_get_picker_selection - user_id always comes from the
    # authenticated connection, never from the client payload.
    if not connection.user:
        connection.send_error(msg["id"], "no_user", "User not available")
        return
    user_id = connection.user.id

    scope_id = _normalize_picker_scope_id(msg.get("scope_id"))
    selection_in = msg.get("selection") or {}
    cleaned = {}
    if isinstance(selection_in, dict):
        for key, value in selection_in.items():
            if not isinstance(key, str):
                continue
            cleaned[key] = bool(value)

    data = await _async_get_picker_data(hass)
    users = data.get("users")
    if not isinstance(users, dict):
        users = {}
        data["users"] = users
    user_entry = users.get(user_id)
    if not isinstance(user_entry, dict):
        user_entry = {}
    scopes = user_entry.get("scopes")
    if not isinstance(scopes, dict):
        scopes = {}
    scopes[scope_id] = {"selection": cleaned}
    user_entry["scopes"] = scopes
    if scope_id == _PICKER_DEFAULT_SCOPE_ID:
        user_entry["selection"] = cleaned
    users[user_id] = user_entry
    await _async_save_picker_data(hass, data)

    connection.send_result(msg["id"], {"ok": True})


_START_BOOST_SERVICE_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): vol.Any(str, [str]),
        vol.Optional("time"): vol.Any(
            None,
            str,
            {
                vol.Optional("days", default=0): vol.Coerce(int),
                vol.Optional("hours", default=0): vol.Coerce(int),
                vol.Optional("minutes", default=0): vol.Coerce(int),
                vol.Optional("seconds", default=0): vol.Coerce(int),
                vol.Optional("milliseconds", default=0): vol.Coerce(int),
            },
        ),
        vol.Optional("temperature"): vol.Coerce(float),
        vol.Optional("temperature_delta"): vol.Coerce(float),
    },
    extra=vol.ALLOW_EXTRA,
)

_FINISH_BOOST_SERVICE_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): vol.Any(str, [str]),
    },
    extra=vol.ALLOW_EXTRA,
)


@callback
def _get_entity_id(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> str | None:
    entity_reg = er.async_get(hass)
    unique_id = f"{entry_id}_{unique_id_suffix}"
    for entry in entity_reg.entities.values():
        if entry.unique_id == unique_id:
            return entry.entity_id
    return None


@callback
def _entry_id_from_device_id(hass: HomeAssistant, device_id: str) -> str | None:
    entity_reg = er.async_get(hass)
    for config_entry in hass.config_entries.async_entries(DOMAIN):
        if (
            config_entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
            != ENTRY_TYPE_THERMOSTAT
        ):
            continue
        finish_entity_id = _get_entity_id(
            hass, config_entry.entry_id, UNIQUE_ID_BOOST_FINISH
        )
        if not finish_entity_id:
            continue
        reg_entry = entity_reg.async_get(finish_entity_id)
        if reg_entry is not None and reg_entry.device_id == device_id:
            return config_entry.entry_id
    return None


def _normalize_to_list(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(item) for item in value if item]
    return [str(value)]


@callback
def _get_thermostat_target_temperature(
    hass: HomeAssistant, thermostat_entity_id: str
) -> float | None:
    state = hass.states.get(thermostat_entity_id)
    if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
        return None
    value = state.attributes.get("temperature")
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


@callback
def _get_thermostat_current_temperature(
    hass: HomeAssistant, thermostat_entity_id: str
) -> float | None:
    state = hass.states.get(thermostat_entity_id)
    if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
        return None
    value = state.attributes.get("current_temperature")
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


@callback
def _thermostat_setpoint_step(hass: HomeAssistant, thermostat_entity_id: str) -> float:
    """Return the thermostat's setpoint step, with a unit-based default."""
    state = hass.states.get(thermostat_entity_id)
    raw = state.attributes.get("target_temp_step") if state is not None else None
    try:
        step = float(raw)
    except (TypeError, ValueError):
        step = 0.0
    if step > 0:
        return step
    is_fahrenheit = hass.config.units.temperature_unit == UnitOfTemperature.FAHRENHEIT
    return 1.0 if is_fahrenheit else 0.5


@callback
def _offset_boost_temperature(
    hass: HomeAssistant, thermostat_entity_id: str, offset: float
) -> float:
    """Return room temperature + offset, rounded to the thermostat's step.

    Falls back to the target temperature when the thermostat doesn't report a
    room (current) temperature. Clamping to min/max happens when the boost
    starts.
    """
    base_temperature = _get_thermostat_current_temperature(hass, thermostat_entity_id)
    base_source = "current"
    if base_temperature is None:
        base_temperature = _get_thermostat_target_temperature(
            hass, thermostat_entity_id
        )
        base_source = "target"
    if base_temperature is None:
        raise HomeAssistantError(
            "Unable to determine current or target temperature for "
            f"{thermostat_entity_id}."
        )
    step = _thermostat_setpoint_step(hass, thermostat_entity_id)
    raw = base_temperature + offset
    rounded = round(round(raw / step) * step, 2)
    _LOGGER.debug(
        "Offset boost temperature for %s: %s temperature %s %+g = %s, "
        "rounded to step %s -> %s",
        thermostat_entity_id,
        base_source,
        base_temperature,
        offset,
        raw,
        step,
        rounded,
    )
    return rounded


async def _async_handle_finish_boost(hass: HomeAssistant, call: ServiceCall) -> None:
    entry_ids: set[str] = set()
    for device_id in _normalize_to_list(call.data.get("device_id")):
        entry_id = _entry_id_from_device_id(hass, device_id)
        if entry_id is None:
            raise HomeAssistantError(
                f"Unable to resolve thermostat_boost entry from device_id: {device_id}"
            )
        entry_ids.add(entry_id)

    if not entry_ids:
        raise HomeAssistantError("finish_boost requires device_id.")

    # Finish every selected thermostat concurrently rather than one after
    # another - each one is independent (own snapshot/timer keys), so
    # there's no reason the slowest thermostat should hold up the others.
    results = await asyncio.gather(
        *(
            async_finish_boost_for_entry(hass, resolved_entry_id)
            for resolved_entry_id in entry_ids
        ),
        return_exceptions=True,
    )
    errors = [result for result in results if isinstance(result, Exception)]
    if errors:
        raise HomeAssistantError(
            "Failed to finish boost for one or more thermostats: "
            + "; ".join(str(error) for error in errors)
        )


async def _async_handle_start_boost(hass: HomeAssistant, call: ServiceCall) -> None:
    # Deferred import: avoids a module-level import cycle risk between the
    # package's own __init__.py and its sensor platform module, and keeps
    # async_start_boost_for_entry (the per-thermostat boost logic, unrelated
    # to service registration) living in sensor.py where it always has.
    from .sensor import async_start_boost_for_entry

    entry_ids: set[str] = set()
    for device_id in _normalize_to_list(call.data.get("device_id")):
        entry_id = _entry_id_from_device_id(hass, device_id)
        if entry_id is None:
            raise HomeAssistantError(
                f"Unable to resolve thermostat_boost entry from device_id: {device_id}"
            )
        entry_ids.add(entry_id)

    if not entry_ids:
        raise HomeAssistantError("start_boost requires device_id.")

    requested_temperature = call.data.get("temperature")
    temperature_delta = call.data.get("temperature_delta")
    if requested_temperature is not None and temperature_delta is not None:
        raise HomeAssistantError(
            "temperature and temperature_delta cannot both be provided."
        )

    # Resolve each thermostat's target temperature up front (cheap,
    # synchronous), then start every boost concurrently rather than one
    # after another - a slow thermostat (e.g. a template climate with its
    # own delays) no longer holds up the rest.
    start_calls = []
    for resolved_entry_id in entry_ids:
        resolved_temperature = requested_temperature
        if temperature_delta is not None:
            entry_data = get_thermostat_entry_data(hass, resolved_entry_id)
            if entry_data is None:
                raise HomeAssistantError(
                    f"No thermostat data found for {resolved_entry_id}."
                )
            resolved_temperature = _offset_boost_temperature(
                hass, entry_data.thermostat_entity_id, float(temperature_delta)
            )
        start_calls.append(
            async_start_boost_for_entry(
                hass,
                resolved_entry_id,
                time=call.data.get("time"),
                temperature=resolved_temperature,
            )
        )
    results = await asyncio.gather(*start_calls, return_exceptions=True)
    errors = [result for result in results if isinstance(result, Exception)]
    if errors:
        raise HomeAssistantError(
            "Failed to start boost for one or more thermostats: "
            + "; ".join(str(error) for error in errors)
        )


def _async_setup_services(hass: HomeAssistant) -> None:
    """Register the start_boost/finish_boost actions.

    Called once from async_setup, not per config entry, so the actions
    exist for the integration's whole lifetime - including while no
    thermostat is configured, or after the last one is removed - rather
    than disappearing and reappearing with each entry. Calling either
    action with a device_id that doesn't currently resolve to a configured
    Thermostat Boost device raises a clear HomeAssistantError naming the
    device_id, instead of the action itself being missing.
    """

    async def _handle_finish_boost(call: ServiceCall) -> None:
        await _async_handle_finish_boost(hass, call)

    async def _handle_start_boost(call: ServiceCall) -> None:
        await _async_handle_start_boost(hass, call)

    hass.services.async_register(
        DOMAIN,
        SERVICE_FINISH_BOOST,
        _handle_finish_boost,
        schema=_FINISH_BOOST_SERVICE_SCHEMA,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_START_BOOST,
        _handle_start_boost,
        schema=_START_BOOST_SERVICE_SCHEMA,
    )


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Set up Thermostat Boost (called once, independent of config entries)."""
    del config
    _async_setup_services(hass)
    return True


async def async_migrate_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Migrate older config entry versions to the current format.

    Version 1 -> 2: move call_for_heat_enabled and track_on_device_changes
    from entry.data into entry.options, so they can be changed via the
    reconfigure flow without removing and re-adding the entry.
    """
    if entry.version > 2:
        return False

    if entry.version == 1:
        new_data = {k: v for k, v in entry.data.items()
                    if k not in (CONF_CALL_FOR_HEAT_ENABLED, CONF_TRACK_ON_DEVICE_CHANGES)}
        new_options = {
            CONF_CALL_FOR_HEAT_ENABLED: bool(
                entry.data.get(CONF_CALL_FOR_HEAT_ENABLED, False)
            ),
            CONF_TRACK_ON_DEVICE_CHANGES: bool(
                entry.data.get(CONF_TRACK_ON_DEVICE_CHANGES, False)
            ),
        }
        hass.config_entries.async_update_entry(
            entry, data=new_data, options=new_options, version=2
        )

    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Thermostat Boost from a config entry."""
    entry_type = entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
    hass.data.setdefault(DOMAIN, {})
    await JSModuleRegistration(hass).async_register()
    _async_register_picker_ws(hass)
    _cleanup_legacy_aggregate_entity_binding(hass)
    await _async_ensure_known_devices_baseline(hass)

    if entry_type == ENTRY_TYPE_AGGREGATE:
        # Aggregate entries carry no data of their own; runtime_data stays
        # None. Set it explicitly (rather than leaving it unset) so every
        # entry, thermostat or aggregate, has a deterministic runtime_data
        # value the moment async_setup_entry has run for it.
        entry.runtime_data = None
        await hass.config_entries.async_forward_entry_setups(
            entry, AGGREGATE_PLATFORMS
        )
        return True

    thermostat_entity_id = entry.data[CONF_THERMOSTAT]
    thermostat_name = get_thermostat_name(hass, thermostat_entity_id)

    if "finish_listener" not in hass.data[DOMAIN]:
        def _handle_timer_finished_event(event) -> None:
            hass.add_job(_handle_timer_finished(hass, event))

        hass.data[DOMAIN]["finish_listener"] = hass.bus.async_listen(
            EVENT_TIMER_FINISHED,
            _handle_timer_finished_event,
        )
    if "finish_callback" not in hass.data[DOMAIN]:
        hass.data[DOMAIN]["finish_callback"] = async_finish_boost_for_entry

    # Per-entry state lives on runtime_data (typed, entry-scoped, cleared
    # automatically with the entry) instead of hass.data[DOMAIN][entry_id].
    # call_for_heat_enabled and track_on_device_changes now live in
    # entry.options (since config entry version 2); fall back to entry.data
    # so entries that haven't been migrated yet still work correctly on the
    # first restart after upgrading.
    entry.runtime_data = ThermostatEntryData(
        thermostat_entity_id=thermostat_entity_id,
        thermostat_name=thermostat_name,
        call_for_heat_enabled=bool(
            entry.options.get(
                CONF_CALL_FOR_HEAT_ENABLED,
                entry.data.get(CONF_CALL_FOR_HEAT_ENABLED, False),
            )
        ),
        track_on_device_changes=bool(
            entry.options.get(
                CONF_TRACK_ON_DEVICE_CHANGES,
                entry.data.get(CONF_TRACK_ON_DEVICE_CHANGES, False),
            )
        ),
    )

    # Clean up legacy entities if they exist:
    # - boost timer entity (pre-1.0)
    # - Boost Time Selector number (replaced by the Boost Duration select in 1.6.0)
    entity_reg = er.async_get(hass)
    legacy_unique_ids = {
        f"{entry.entry_id}_boost_timer",
        f"{entry.entry_id}_{UNIQUE_ID_TIME_SELECTOR}",
    }
    for entity_entry in list(entity_reg.entities.values()):
        if (
            entity_entry.platform == DOMAIN
            and entity_entry.unique_id in legacy_unique_ids
        ):
            entity_reg.async_remove(entity_entry.entity_id)

    await hass.config_entries.async_forward_entry_setups(entry, THERMOSTAT_PLATFORMS)
    await _async_ensure_aggregate_entry(hass)
    aggregate = hass.data.get(DOMAIN, {}).get("call_for_heat_aggregate_entity")
    if aggregate is not None:
        aggregate.async_refresh_tracked_entities()
    return True


async def _handle_timer_finished(hass: HomeAssistant, event) -> None:
    """Handle timer finish event by calling finish_boost service."""
    entry_id = event.data.get("entry_id")
    if not entry_id:
        return

    expired_while_offline = bool(event.data.get("expired_while_offline"))
    await async_finish_boost_for_entry(
        hass,
        entry_id,
        expired_while_offline=expired_while_offline,
    )


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a Thermostat Boost config entry."""
    entry_type = entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
    platforms = (
        AGGREGATE_PLATFORMS
        if entry_type == ENTRY_TYPE_AGGREGATE
        else THERMOSTAT_PLATFORMS
    )
    unload_ok = await hass.config_entries.async_unload_platforms(entry, platforms)
    if unload_ok:
        if entry_type == ENTRY_TYPE_THERMOSTAT:
            registry = await async_get_timer_registry(hass)
            await registry.async_unload_entry(entry.entry_id)
            async_unregister_external_temperature_monitor(hass, entry.entry_id)
            # No hass.data[DOMAIN][entry.entry_id] to pop any more - the
            # entry's own runtime_data is torn down by HA core itself when
            # the entry unloads.
            if not _get_thermostat_entries(hass, exclude_entry_id=entry.entry_id):
                _cleanup_domain_shared_state(hass)
                await JSModuleRegistration(hass).async_unregister()
            aggregate = hass.data.get(DOMAIN, {}).get("call_for_heat_aggregate_entity")
            if aggregate is not None:
                aggregate.async_refresh_tracked_entities()
        else:
            hass.data.get(DOMAIN, {}).pop("call_for_heat_aggregate_entity", None)
            if _get_thermostat_entries(hass):
                await _async_notify_call_for_heat_delete_blocked(hass)
                await _async_ensure_aggregate_entry(hass)
    return unload_ok


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Remove a Thermostat Boost config entry and clear persisted state."""
    entry_type = entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
    if entry_type == ENTRY_TYPE_AGGREGATE:
        if _get_thermostat_entries(hass):
            await _async_notify_call_for_heat_delete_blocked(hass)
            await _async_ensure_aggregate_entry(hass)
        else:
            await JSModuleRegistration(hass).async_unregister()
        return

    registry = await async_get_timer_registry(hass)
    await registry.async_remove(entry.entry_id)
    async_unregister_external_temperature_monitor(hass, entry.entry_id)
    await async_clear_scheduler_snapshot(hass, entry.entry_id)
    await async_clear_target_temperature_snapshot(hass, entry.entry_id)
    if not _get_thermostat_entries(hass, exclude_entry_id=entry.entry_id):
        _cleanup_domain_shared_state(hass)
        await JSModuleRegistration(hass).async_unregister()
        await _async_remove_aggregate_entries(hass)


async def async_remove_config_entry_device(
    hass: HomeAssistant,
    config_entry: ConfigEntry,
    device_entry: dr.DeviceEntry | str,
) -> bool:
    """Block manual deletion of the aggregate Call for Heat device."""
    del config_entry
    if isinstance(device_entry, str):
        device_registry = dr.async_get(hass)
        resolved_device_entry = device_registry.async_get(device_entry)
        if resolved_device_entry is None:
            return True
        device_entry = resolved_device_entry

    if not _is_call_for_heat_aggregate_device(hass, device_entry):
        return True

    # Preserve expected behavior: once all thermostat entries are gone, aggregate
    # removal is allowed.
    if not _get_thermostat_entries(hass):
        return True

    await _async_notify_call_for_heat_delete_blocked(hass)
    return False


def _get_thermostat_entries(
    hass: HomeAssistant, *, exclude_entry_id: str | None = None
) -> list[ConfigEntry]:
    return [
        domain_entry
        for domain_entry in hass.config_entries.async_entries(DOMAIN)
        if domain_entry.entry_id != exclude_entry_id
        and domain_entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
        == ENTRY_TYPE_THERMOSTAT
    ]


def _get_aggregate_entries(hass: HomeAssistant) -> list[ConfigEntry]:
    return [
        domain_entry
        for domain_entry in hass.config_entries.async_entries(DOMAIN)
        if domain_entry.data.get(CONF_ENTRY_TYPE) == ENTRY_TYPE_AGGREGATE
    ]


async def _async_ensure_aggregate_entry(hass: HomeAssistant) -> None:
    if _get_aggregate_entries(hass):
        return

    domain_data = hass.data.setdefault(DOMAIN, {})
    if domain_data.get("aggregate_entry_creating"):
        return

    domain_data["aggregate_entry_creating"] = True
    try:
        await hass.config_entries.flow.async_init(
            DOMAIN,
            context={"source": "aggregate_auto"},
            data={},
        )
    finally:
        domain_data["aggregate_entry_creating"] = False


async def _async_remove_aggregate_entries(hass: HomeAssistant) -> None:
    for aggregate_entry in _get_aggregate_entries(hass):
        await hass.config_entries.async_remove(aggregate_entry.entry_id)


async def _async_notify_call_for_heat_delete_blocked(hass: HomeAssistant) -> None:
    """Show a stable message when manual aggregate deletion is blocked/reverted."""
    await hass.services.async_call(
        "persistent_notification",
        "create",
        {
            "title": "Thermostat Boost",
            "message": _DELETE_CALL_FOR_HEAT_BLOCKED_MESSAGE,
            "notification_id": f"{DOMAIN}_call_for_heat_delete_blocked",
        },
        blocking=True,
    )


def _cleanup_domain_shared_state(hass: HomeAssistant) -> None:
    """Tear down domain-level listeners once no thermostats remain.

    start_boost/finish_boost are NOT removed here: they're registered once
    in async_setup for the integration's whole lifetime (see
    _async_setup_services), not per-entry, so they stay available - and
    raise a clear error naming the device_id - even with zero thermostats
    configured, rather than disappearing.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})

    if (finish_listener_unsub := domain_data.pop("finish_listener", None)) is not None:
        finish_listener_unsub()

    domain_data.pop("finish_callback", None)


def _cleanup_legacy_aggregate_entity_binding(hass: HomeAssistant) -> None:
    """Remove aggregate entity rows incorrectly bound to thermostat entries."""
    entity_reg = er.async_get(hass)
    aggregate_unique_ids = {
        f"{DOMAIN}_call_for_heat",
        f"{DOMAIN}_call_for_heat_active",
    }
    entries_by_id = {entry.entry_id: entry for entry in hass.config_entries.async_entries(DOMAIN)}
    expected_name = "Call for Heat active"

    for entity_entry in list(entity_reg.entities.values()):
        if entity_entry.unique_id not in aggregate_unique_ids:
            continue

        # Remove legacy aggregate unique_id unconditionally.
        if entity_entry.unique_id == f"{DOMAIN}_call_for_heat":
            entity_reg.async_remove(entity_entry.entity_id)
            continue

        config_entry = entries_by_id.get(entity_entry.config_entry_id)
        bound_to_thermostat = (
            config_entry is not None
            and config_entry.data.get(CONF_ENTRY_TYPE, ENTRY_TYPE_THERMOSTAT)
            == ENTRY_TYPE_THERMOSTAT
        )
        has_stale_name = entity_entry.original_name != expected_name

        if bound_to_thermostat or has_stale_name:
            entity_reg.async_remove(entity_entry.entity_id)


def _is_call_for_heat_aggregate_device(
    hass: HomeAssistant, device_entry: dr.DeviceEntry
) -> bool:
    if any(
        domain == DOMAIN and identifier == _AGGREGATE_DEVICE_IDENTIFIER
        for domain, identifier in device_entry.identifiers
    ):
        return True

    if (
        device_entry.manufacturer == "Thermostat Boost"
        and device_entry.model == "Aggregate"
    ):
        return True

    entity_reg = er.async_get(hass)
    aggregate_unique_ids = {
        f"{DOMAIN}_call_for_heat_active",
        f"{DOMAIN}_call_for_heat",
    }
    for entity_entry in er.async_entries_for_device(
        entity_reg, device_entry.id, include_disabled_entities=True
    ):
        if entity_entry.unique_id in aggregate_unique_ids:
            return True

    return False
