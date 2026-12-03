"""Shared boost actions."""

from __future__ import annotations

import asyncio
import logging
from typing import Callable

from homeassistant.exceptions import HomeAssistantError
from homeassistant.core import HomeAssistant, Context, callback
from homeassistant.helpers.event import async_call_later, async_track_state_change_event
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store

from .binary_sensor import async_set_boost_active_state
from .entity_base import get_thermostat_entry_data
from .const import (
    DOMAIN,
    DURATION_OPTION_NONE,
    UNIQUE_ID_BOOST_ACTIVE,
    UNIQUE_ID_BOOST_DURATION,
    UNIQUE_ID_SCHEDULE_OVERRIDE,
)
from homeassistant.const import STATE_ON, STATE_UNAVAILABLE, STATE_UNKNOWN
from .scheduler_utils import (
    get_scheduler_switches_for_thermostat,
)
from .timer_manager import async_get_timer_registry

_SNAPSHOT_STORAGE_VERSION = 1
_SNAPSHOT_STORAGE_KEY = f"{DOMAIN}.scheduler_snapshot"
_SNAPSHOT_RESTORE_RETRY_DELAY = 15
_SNAPSHOT_RESTORE_PENDING_KEY = "snapshot_restore_pending"
_SNAPSHOT_RESTORE_UNSUB_KEY = "snapshot_restore_unsub"
_FINISH_IN_PROGRESS_KEY = "finish_in_progress"
_EXTERNAL_CHANGE_UNSUB_KEY = "external_change_unsub"
_EXTERNAL_SERVICE_UNSUB_KEY = "external_service_unsub"
_EXTERNAL_REAPPLY_UNSUB_KEY = "external_reapply_unsub"
_EXTERNAL_IGNORE_CONTEXT_KEY = "external_ignore_context"
_EXTERNAL_IGNORE_SERVICE_CONTEXT_KEY = "external_ignore_service_context"
_ACTIVE_TARGET_TEMP_KEY = "active_boost_target"
_EXTERNAL_REAPPLY_DELAY_SECONDS = 5
_TEMP_SNAPSHOT_STORAGE_VERSION = 1
_TEMP_SNAPSHOT_STORAGE_KEY = f"{DOMAIN}.temperature_snapshot"
_LOGGER = logging.getLogger(__name__)

_SNAPSHOT_STORE_KEY = "scheduler_snapshot_store"
_SNAPSHOT_DATA_KEY = "scheduler_snapshot_data"
_SNAPSHOT_LOAD_LOCK_KEY = "scheduler_snapshot_load_lock"
_TEMP_SNAPSHOT_STORE_KEY = "temperature_snapshot_store"
_TEMP_SNAPSHOT_DATA_KEY = "temperature_snapshot_data"
_TEMP_SNAPSHOT_LOAD_LOCK_KEY = "temperature_snapshot_load_lock"


def _get_or_create_lock(domain_data: dict, lock_key: str) -> asyncio.Lock:
    """Return a cached asyncio.Lock, creating it once.

    setdefault() here is a single synchronous dict operation with no await
    in between the get and the set, so this itself cannot race even when
    called concurrently from multiple gathered coroutines.
    """
    return domain_data.setdefault(lock_key, asyncio.Lock())


async def _load_snapshot_store(
    hass: HomeAssistant,
) -> tuple[Store, dict[str, dict[str, str]]]:
    """Return the cached scheduler-snapshot Store and its in-memory data.

    The Store instance and its loaded data are kept in hass.data for as long
    as Home Assistant runs, so a multi-thermostat boost doesn't re-read this
    file from disk once per thermostat. async_save() still writes through to
    disk every time data changes, keeping the two in sync.

    A lock guards the create-and-load step. Without it, two thermostats
    boosted together (via asyncio.gather) could both see no cached store,
    with the first writing the Store into hass.data and then yielding
    control (at the `await store.async_load()` point) before its data is
    set - letting the second coroutine see a non-None store but a missing
    data key, raising KeyError. The lock makes "create store, load it,
    record the data" one atomic unit from every caller's point of view.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    if _SNAPSHOT_DATA_KEY in domain_data:
        return domain_data[_SNAPSHOT_STORE_KEY], domain_data[_SNAPSHOT_DATA_KEY]

    lock = _get_or_create_lock(domain_data, _SNAPSHOT_LOAD_LOCK_KEY)
    async with lock:
        # Re-check: another caller may have finished loading while we were
        # waiting for the lock.
        if _SNAPSHOT_DATA_KEY not in domain_data:
            store = Store(hass, _SNAPSHOT_STORAGE_VERSION, _SNAPSHOT_STORAGE_KEY)
            domain_data[_SNAPSHOT_STORE_KEY] = store
            domain_data[_SNAPSHOT_DATA_KEY] = await store.async_load() or {}
    return domain_data[_SNAPSHOT_STORE_KEY], domain_data[_SNAPSHOT_DATA_KEY]


async def _load_temperature_snapshot_store(hass: HomeAssistant) -> tuple[Store, dict[str, float]]:
    """Return the cached target-temperature snapshot Store and its data.

    See _load_snapshot_store() for why this is cached and lock-guarded.
    """
    domain_data = hass.data.setdefault(DOMAIN, {})
    if _TEMP_SNAPSHOT_DATA_KEY in domain_data:
        return domain_data[_TEMP_SNAPSHOT_STORE_KEY], domain_data[_TEMP_SNAPSHOT_DATA_KEY]

    lock = _get_or_create_lock(domain_data, _TEMP_SNAPSHOT_LOAD_LOCK_KEY)
    async with lock:
        if _TEMP_SNAPSHOT_DATA_KEY not in domain_data:
            store = Store(hass, _TEMP_SNAPSHOT_STORAGE_VERSION, _TEMP_SNAPSHOT_STORAGE_KEY)
            domain_data[_TEMP_SNAPSHOT_STORE_KEY] = store
            domain_data[_TEMP_SNAPSHOT_DATA_KEY] = await store.async_load() or {}
    return domain_data[_TEMP_SNAPSHOT_STORE_KEY], domain_data[_TEMP_SNAPSHOT_DATA_KEY]


def _get_snapshot_restore_pending(hass: HomeAssistant) -> set[str]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    pending = domain_data.get(_SNAPSHOT_RESTORE_PENDING_KEY)
    if isinstance(pending, set):
        return pending
    if isinstance(pending, dict):
        migrated = set(pending)
        domain_data[_SNAPSHOT_RESTORE_PENDING_KEY] = migrated
        return migrated
    migrated = set()
    domain_data[_SNAPSHOT_RESTORE_PENDING_KEY] = migrated
    return migrated


def _get_snapshot_restore_unsub(
    hass: HomeAssistant,
) -> dict[str, Callable[[], None]]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_SNAPSHOT_RESTORE_UNSUB_KEY, {})


def _get_finish_in_progress(hass: HomeAssistant) -> set[str]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_FINISH_IN_PROGRESS_KEY, set())


def _get_external_change_unsubs(
    hass: HomeAssistant,
) -> dict[str, Callable[[], None]]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_EXTERNAL_CHANGE_UNSUB_KEY, {})


def _get_external_service_unsubs(
    hass: HomeAssistant,
) -> dict[str, Callable[[], None]]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_EXTERNAL_SERVICE_UNSUB_KEY, {})


def _get_external_reapply_unsubs(
    hass: HomeAssistant,
) -> dict[str, Callable[[], None]]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_EXTERNAL_REAPPLY_UNSUB_KEY, {})


def _get_external_ignore_contexts(hass: HomeAssistant) -> dict[str, set[str]]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_EXTERNAL_IGNORE_CONTEXT_KEY, {})


def _get_external_ignore_service_contexts(
    hass: HomeAssistant,
) -> dict[str, set[str]]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_EXTERNAL_IGNORE_SERVICE_CONTEXT_KEY, {})

def _get_active_boost_targets(hass: HomeAssistant) -> dict[str, float]:
    domain_data = hass.data.setdefault(DOMAIN, {})
    return domain_data.setdefault(_ACTIVE_TARGET_TEMP_KEY, {})


@callback
def async_register_external_ignore_context(
    hass: HomeAssistant, entry_id: str, context_id: str | None
) -> None:
    """Register a context id to ignore for external-change detection."""
    if not context_id:
        return
    ignore = _get_external_ignore_contexts(hass).setdefault(entry_id, set())
    ignore.add(context_id)


@callback
def async_cancel_pending_scheduler_callbacks(hass: HomeAssistant, entry_id: str) -> None:
    """Cancel pending delayed scheduler callbacks for an entry."""
    restore_unsubs = _get_snapshot_restore_unsub(hass)

    restore_cancelled = False
    if (unsub := restore_unsubs.pop(entry_id, None)) is not None:
        unsub()
        restore_cancelled = True

    _get_snapshot_restore_pending(hass).discard(entry_id)

    if restore_cancelled:
        _LOGGER.debug(
            "Cancelled pending scheduler restore callback for %s",
            entry_id,
        )


def _schedule_snapshot_restore_retry(
    hass: HomeAssistant, entry_id: str
) -> None:
    pending = _get_snapshot_restore_pending(hass)
    pending.add(entry_id)

    restore_unsubs = _get_snapshot_restore_unsub(hass)
    if entry_id in restore_unsubs:
        _LOGGER.debug(
            "Scheduler restore retry already queued for %s",
            entry_id,
        )
        return

    _LOGGER.debug(
        "Queueing scheduler restore retry for %s in %ss",
        entry_id,
        _SNAPSHOT_RESTORE_RETRY_DELAY,
    )

    @callback
    def _retry(_now) -> None:
        restore_unsubs.pop(entry_id, None)
        pending.discard(entry_id)
        hass.add_job(async_restore_scheduler_snapshot(hass, entry_id))

    restore_unsubs[entry_id] = async_call_later(
        hass, _SNAPSHOT_RESTORE_RETRY_DELAY, _retry
    )


async def _async_run_scheduler_actions(
    hass: HomeAssistant, entry_id: str, entity_ids: list[str]
) -> None:
    """Run Scheduler actions for restored ON-state schedule switches."""
    target_entities = sorted({entity_id for entity_id in entity_ids if entity_id})
    if not target_entities:
        return

    for entity_id in target_entities:
        try:
            _LOGGER.debug(
                "Scheduler run_action started for %s via %s",
                entry_id,
                entity_id,
            )
            await hass.services.async_call(
                "scheduler",
                "run_action",
                {"entity_id": entity_id},
                blocking=True,
            )
            _LOGGER.debug(
                "Scheduler run_action completed for %s via %s",
                entry_id,
                entity_id,
            )
        except HomeAssistantError as err:
            _LOGGER.warning(
                "Scheduler run_action failed for %s via %s: %s",
                entry_id,
                entity_id,
                err,
            )


async def async_create_scheduler_scene(
    hass: HomeAssistant, entry_id: str, thermostat_entity_id: str
) -> list[str]:
    """Persist scheduler switch states and return the entity_ids."""
    scheduler_switches = get_scheduler_switches_for_thermostat(
        hass, thermostat_entity_id
    )
    if not scheduler_switches:
        _LOGGER.debug(
            "No scheduler switches found to snapshot for %s (%s)",
            entry_id,
            thermostat_entity_id,
        )
        return []

    snapshot: dict[str, str] = {}
    for entity_id in scheduler_switches:
        state = hass.states.get(entity_id)
        if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
            continue
        snapshot[entity_id] = state.state
    _LOGGER.debug(
        "Captured scheduler snapshot for %s: %s",
        entry_id,
        snapshot,
    )

    store, data = await _load_snapshot_store(hass)
    data[entry_id] = snapshot
    await store.async_save(data)
    return list(snapshot.keys())


async def async_restore_scheduler_snapshot(
    hass: HomeAssistant,
    entry_id: str,
) -> None:
    """Restore scheduler switch states from persistent storage."""
    # Do not restore schedules while boost or override is active.
    if _is_switch_on(hass, entry_id, UNIQUE_ID_BOOST_ACTIVE):
        _get_snapshot_restore_pending(hass).discard(entry_id)
        _LOGGER.debug(
            "Scheduler restore skipped for %s: boost is currently active",
            entry_id,
        )
        return
    if _is_switch_on(hass, entry_id, UNIQUE_ID_SCHEDULE_OVERRIDE):
        _get_snapshot_restore_pending(hass).discard(entry_id)
        _LOGGER.debug(
            "Scheduler restore skipped for %s: schedule override is currently active",
            entry_id,
        )
        return

    store, data = await _load_snapshot_store(hass)
    snapshot = data.get(entry_id)
    if snapshot is None:
        _get_snapshot_restore_pending(hass).discard(entry_id)
        _LOGGER.debug(
            "Scheduler restore skipped for %s: no stored scheduler snapshot",
            entry_id,
        )
        return

    if not snapshot:
        data.pop(entry_id, None)
        await store.async_save(data)
        _get_snapshot_restore_pending(hass).discard(entry_id)
        _LOGGER.debug(
            "Scheduler restore for %s found an empty snapshot; cleared stored entry",
            entry_id,
        )
        return

    missing_entities = [
        entity_id
        for entity_id in snapshot
        if (
            (state := hass.states.get(entity_id)) is None
            or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE)
        )
    ]
    if missing_entities:
        _LOGGER.debug(
            "Deferring scheduler restore for %s; entities unavailable: %s",
            entry_id,
            missing_entities,
        )
        _schedule_snapshot_restore_retry(
            hass,
            entry_id,
        )
        return

    to_turn_on = [entity_id for entity_id, state in snapshot.items() if state == "on"]
    to_turn_off = [entity_id for entity_id, state in snapshot.items() if state != "on"]
    _LOGGER.debug(
        "Scheduler restore executing for %s: turn_on=%s, turn_off=%s",
        entry_id,
        to_turn_on,
        to_turn_off,
    )

    try:
        if to_turn_on:
            _LOGGER.debug(
                "Scheduler restore action (turn_on) started for %s: %s",
                entry_id,
                to_turn_on,
            )
            await hass.services.async_call(
                "switch",
                "turn_on",
                {"entity_id": to_turn_on},
                blocking=True,
            )
            _LOGGER.debug(
                "Scheduler restore action (turn_on) completed for %s: %s",
                entry_id,
                to_turn_on,
            )
        if to_turn_off:
            _LOGGER.debug(
                "Scheduler restore action (turn_off) started for %s: %s",
                entry_id,
                to_turn_off,
            )
            await hass.services.async_call(
                "switch",
                "turn_off",
                {"entity_id": to_turn_off},
                blocking=True,
            )
            _LOGGER.debug(
                "Scheduler restore action (turn_off) completed for %s: %s",
                entry_id,
                to_turn_off,
            )
        # Run scheduler actions for restored ON schedules so scheduler can re-apply
        # effective setpoints after switches are restored.
        if to_turn_on:
            await _async_run_scheduler_actions(hass, entry_id, to_turn_on)
    except HomeAssistantError as err:
        _LOGGER.warning(
            "Scheduler snapshot restore failed for %s (on=%s, off=%s): %s",
            entry_id,
            to_turn_on,
            to_turn_off,
            err,
        )
        _schedule_snapshot_restore_retry(
            hass,
            entry_id,
        )
        return

    data.pop(entry_id, None)
    await store.async_save(data)
    _get_snapshot_restore_pending(hass).discard(entry_id)
    _LOGGER.debug("Scheduler restore completed successfully for %s", entry_id)


async def async_clear_scheduler_snapshot(hass: HomeAssistant, entry_id: str) -> None:
    """Clear stored scheduler snapshot for an entry."""
    store, data = await _load_snapshot_store(hass)
    if entry_id in data:
        data.pop(entry_id, None)
        await store.async_save(data)
    async_cancel_pending_scheduler_callbacks(hass, entry_id)


async def _has_scheduler_snapshot(hass: HomeAssistant, entry_id: str) -> bool:
    """Return whether a scheduler snapshot exists for this entry."""
    _store, data = await _load_snapshot_store(hass)
    return entry_id in data


@callback
def _get_current_target_temperature(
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


async def async_store_target_temperature_snapshot(
    hass: HomeAssistant, entry_id: str, thermostat_entity_id: str
) -> float | None:
    """Persist current thermostat target temperature for later restore."""
    temperature = _get_current_target_temperature(hass, thermostat_entity_id)
    if temperature is None:
        _LOGGER.debug(
            "No target temperature available to snapshot for %s (%s)",
            entry_id,
            thermostat_entity_id,
        )
        return None

    store, data = await _load_temperature_snapshot_store(hass)
    data[entry_id] = temperature
    await store.async_save(data)
    _LOGGER.debug(
        "Stored target temperature snapshot for %s (%s): %s",
        entry_id,
        thermostat_entity_id,
        temperature,
    )
    return temperature


async def async_store_target_temperature_snapshot_value(
    hass: HomeAssistant,
    entry_id: str,
    thermostat_entity_id: str,
    temperature: float | None,
) -> float | None:
    """Persist provided thermostat target temperature for later restore."""
    if temperature is None:
        _LOGGER.debug(
            "No target temperature value available to snapshot for %s (%s)",
            entry_id,
            thermostat_entity_id,
        )
        return None
    try:
        temperature = float(temperature)
    except (TypeError, ValueError):
        _LOGGER.debug(
            "Invalid target temperature value to snapshot for %s (%s): %s",
            entry_id,
            thermostat_entity_id,
            temperature,
        )
        return None

    store, data = await _load_temperature_snapshot_store(hass)
    data[entry_id] = temperature
    await store.async_save(data)
    _LOGGER.debug(
        "Stored target temperature snapshot (override) for %s (%s): %s",
        entry_id,
        thermostat_entity_id,
        temperature,
    )
    return temperature


async def async_restore_target_temperature_snapshot(
    hass: HomeAssistant, entry_id: str, thermostat_entity_id: str
) -> bool:
    """Restore thermostat target temperature from persistent storage."""
    store, data = await _load_temperature_snapshot_store(hass)
    if entry_id not in data:
        _LOGGER.debug(
            "No target temperature snapshot found for %s",
            entry_id,
        )
        return False

    try:
        temperature = float(data[entry_id])
    except (TypeError, ValueError) as err:
        _LOGGER.warning(
            "Invalid target temperature snapshot for %s (%s): %s",
            entry_id,
            data.get(entry_id),
            err,
        )
        data.pop(entry_id, None)
        await store.async_save(data)
        return False

    try:
        await hass.services.async_call(
            "climate",
            "set_temperature",
            {
                "entity_id": thermostat_entity_id,
                "temperature": temperature,
            },
            blocking=True,
        )
    except HomeAssistantError as err:
        _LOGGER.warning(
            "Failed to restore target temperature for %s (%s): %s",
            entry_id,
            thermostat_entity_id,
            err,
        )
        return False

    data.pop(entry_id, None)
    await store.async_save(data)
    _LOGGER.debug(
        "Restored target temperature snapshot for %s (%s): %s",
        entry_id,
        thermostat_entity_id,
        temperature,
    )
    return True


async def async_clear_target_temperature_snapshot(
    hass: HomeAssistant, entry_id: str
) -> None:
    """Clear stored target-temperature snapshot for an entry."""
    store, data = await _load_temperature_snapshot_store(hass)
    if entry_id in data:
        data.pop(entry_id, None)
        await store.async_save(data)
        _LOGGER.debug("Cleared target temperature snapshot for %s", entry_id)


@callback
def _get_state_target_temperature(state) -> float | None:
    if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
        return None
    value = state.attributes.get("temperature")
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


@callback
def async_unregister_external_temperature_monitor(hass: HomeAssistant, entry_id: str) -> None:
    """Stop monitoring external temperature changes for a boost entry."""
    if (unsub := _get_external_change_unsubs(hass).pop(entry_id, None)) is not None:
        unsub()
    if (unsub := _get_external_service_unsubs(hass).pop(entry_id, None)) is not None:
        unsub()
    if (unsub := _get_external_reapply_unsubs(hass).pop(entry_id, None)) is not None:
        unsub()
    _get_active_boost_targets(hass).pop(entry_id, None)
    _get_external_ignore_contexts(hass).pop(entry_id, None)
    _get_external_ignore_service_contexts(hass).pop(entry_id, None)


async def async_register_external_temperature_monitor(
    hass: HomeAssistant,
    entry_id: str,
    thermostat_entity_id: str,
    boost_target_temp: float,
) -> None:
    """Monitor for external target changes during a boost and update snapshot."""
    async_unregister_external_temperature_monitor(hass, entry_id)
    _get_active_boost_targets(hass)[entry_id] = float(boost_target_temp)
    _get_external_ignore_service_contexts(hass).setdefault(entry_id, set())
    _LOGGER.debug(
        "External temp monitor registered for %s (%s) with boost_target=%s",
        entry_id,
        thermostat_entity_id,
        boost_target_temp,
    )

    @callback
    def _handle_service_call(event) -> None:
        if event.data.get("domain") != "climate":
            return
        if event.data.get("service") != "set_temperature":
            return
        service_data = event.data.get("service_data") or {}
        entity_ids = service_data.get("entity_id")
        if isinstance(entity_ids, str):
            match = entity_ids == thermostat_entity_id
        elif isinstance(entity_ids, list):
            match = thermostat_entity_id in entity_ids
        else:
            match = False
        if not match:
            return
        if event.context:
            _get_external_ignore_service_contexts(hass)[entry_id].add(event.context.id)
            _LOGGER.debug(
                "Service call captured for %s (%s): context_id=%s",
                entry_id,
                thermostat_entity_id,
                event.context.id,
            )

    _get_external_service_unsubs(hass)[entry_id] = hass.bus.async_listen(
        "call_service", _handle_service_call
    )

    @callback
    def _handle_state_change(event) -> None:
        if not _is_switch_on(hass, entry_id, UNIQUE_ID_BOOST_ACTIVE):
            return
        _LOGGER.debug(
            "State change seen for %s (%s): context_id=%s user_id=%s parent_id=%s",
            entry_id,
            thermostat_entity_id,
            event.context.id if event.context else None,
            event.context.user_id if event.context else None,
            event.context.parent_id if event.context else None,
        )
        if event.context and event.context.user_id:
            _LOGGER.debug(
                "State change ignored (user-context) for %s (%s): user_id=%s",
                entry_id,
                thermostat_entity_id,
                event.context.user_id,
            )
            return
        new_state = event.data.get("new_state")
        old_state = event.data.get("old_state")
        new_temp = _get_state_target_temperature(new_state)
        old_temp = _get_state_target_temperature(old_state)
        if new_temp is None or new_temp == old_temp:
            return
        context_id = event.context.id if event.context else None
        parent_id = event.context.parent_id if event.context else None
        ignore = _get_external_ignore_contexts(hass).get(entry_id)
        if ignore:
            if context_id and context_id in ignore:
                ignore.discard(context_id)
                _LOGGER.debug(
                    "State change ignored (self-context) for %s (%s): %s",
                    entry_id,
                    thermostat_entity_id,
                    context_id,
                )
                return
            if parent_id and parent_id in ignore:
                ignore.discard(parent_id)
                _LOGGER.debug(
                    "State change ignored (self-parent) for %s (%s): %s",
                    entry_id,
                    thermostat_entity_id,
                    parent_id,
                )
                return
        service_ignore = _get_external_ignore_service_contexts(hass).get(entry_id)
        if service_ignore:
            if context_id and context_id in service_ignore:
                service_ignore.discard(context_id)
                _LOGGER.debug(
                    "State change ignored (service-context) for %s (%s): %s",
                    entry_id,
                    thermostat_entity_id,
                    context_id,
                )
                return
            if parent_id and parent_id in service_ignore:
                service_ignore.discard(parent_id)
                _LOGGER.debug(
                    "State change ignored (service-parent) for %s (%s): %s",
                    entry_id,
                    thermostat_entity_id,
                    parent_id,
                )
                return
        hass.async_create_task(
            _async_handle_external_target_change(
                hass, entry_id, thermostat_entity_id, new_temp
            )
        )

    _get_external_change_unsubs(hass)[entry_id] = async_track_state_change_event(
        hass,
        [thermostat_entity_id],
        _handle_state_change,
    )


async def _async_handle_external_target_change(
    hass: HomeAssistant,
    entry_id: str,
    thermostat_entity_id: str,
    new_temp: float,
) -> None:
    _LOGGER.debug(
        "External target change detected for %s (%s): %s",
        entry_id,
        thermostat_entity_id,
        new_temp,
    )
    await async_store_target_temperature_snapshot_value(
        hass, entry_id, thermostat_entity_id, new_temp
    )
    _schedule_boost_temperature_reapply(hass, entry_id, thermostat_entity_id)


@callback
def _schedule_boost_temperature_reapply(
    hass: HomeAssistant, entry_id: str, thermostat_entity_id: str
) -> None:
    if (unsub := _get_external_reapply_unsubs(hass).pop(entry_id, None)) is not None:
        unsub()

    def _reapply(_now) -> None:
        hass.loop.call_soon_threadsafe(
            hass.async_create_task,
            _async_reapply_boost_temperature(hass, entry_id, thermostat_entity_id),
        )

    _get_external_reapply_unsubs(hass)[entry_id] = async_call_later(
        hass, _EXTERNAL_REAPPLY_DELAY_SECONDS, _reapply
    )


async def _async_reapply_boost_temperature(
    hass: HomeAssistant, entry_id: str, thermostat_entity_id: str
) -> None:
    if not _is_switch_on(hass, entry_id, UNIQUE_ID_BOOST_ACTIVE):
        return
    target_temp = _get_active_boost_targets(hass).get(entry_id)
    if target_temp is None:
        return
    context = Context()
    ignore_contexts = _get_external_ignore_contexts(hass).setdefault(entry_id, set())
    ignore_contexts.add(context.id)
    _LOGGER.debug(
        "Reapplying boost target temperature for %s (%s): %s",
        entry_id,
        thermostat_entity_id,
        target_temp,
    )
    await hass.services.async_call(
        "climate",
        "set_temperature",
        {
            "entity_id": thermostat_entity_id,
            "temperature": target_temp,
        },
        blocking=True,
        context=context,
    )


@callback
def _get_entity_id(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> str | None:
    entity_reg = er.async_get(hass)
    unique_id = f"{entry_id}_{unique_id_suffix}"
    for entry in entity_reg.entities.values():
        if entry.unique_id == unique_id:
            return entry.entity_id
    return None


async def async_finish_boost_for_entry(
    hass: HomeAssistant, entry_id: str, *, expired_while_offline: bool = False
) -> None:
    """Finish boost for a config entry."""
    finish_in_progress = _get_finish_in_progress(hass)
    if entry_id in finish_in_progress:
        _LOGGER.debug(
            "Finish boost request ignored for %s: another finish is already running",
            entry_id,
        )
        return
    finish_in_progress.add(entry_id)

    try:
        _LOGGER.debug(
            "Finish boost started for %s (expired_while_offline=%s)",
            entry_id,
            expired_while_offline,
        )
        data = get_thermostat_entry_data(hass, entry_id)
        if not data:
            _LOGGER.debug("Finish boost skipped for %s: entry not found", entry_id)
            return

        async_unregister_external_temperature_monitor(hass, entry_id)

        registry = await async_get_timer_registry(hass)
        timer = await registry.async_get_timer(
            entry_id,
            data.thermostat_entity_id,
            data.thermostat_name,
        )
        await timer.async_cancel()
        _LOGGER.debug("Finish boost step complete for %s: timer cancelled", entry_id)

        duration_entity_id = _get_entity_id(
            hass, entry_id, UNIQUE_ID_BOOST_DURATION
        )
        if duration_entity_id:
            await hass.services.async_call(
                "select",
                "select_option",
                {"entity_id": duration_entity_id, "option": DURATION_OPTION_NONE},
                blocking=True,
            )
            _LOGGER.debug(
                "Finish boost step complete for %s: duration reset to %s "
                "(entity_id=%s)",
                entry_id,
                DURATION_OPTION_NONE,
                duration_entity_id,
            )

        async_set_boost_active_state(hass, entry_id, False)
        _LOGGER.debug(
            "Finish boost step complete for %s: boost marked inactive",
            entry_id,
        )

        thermostat_entity_id = data.thermostat_entity_id
        schedule_override_active = _is_switch_on(
            hass, entry_id, UNIQUE_ID_SCHEDULE_OVERRIDE
        )
        scheduler_switches = get_scheduler_switches_for_thermostat(
            hass, thermostat_entity_id
        )
        no_schedules_detected = not scheduler_switches
        has_scheduler_snapshot = await _has_scheduler_snapshot(hass, entry_id)
        _LOGGER.debug(
            "Finish boost restore decision for %s: schedule_override_active=%s, "
            "no_schedules_detected=%s, has_scheduler_snapshot=%s",
            entry_id,
            schedule_override_active,
            no_schedules_detected,
            has_scheduler_snapshot,
        )

        # Prefer scheduler restoration whenever a scheduler snapshot exists.
        if schedule_override_active or not has_scheduler_snapshot:
            _LOGGER.debug(
                "Finish boost for %s selecting target-temperature restore path",
                entry_id,
            )
            restored = await async_restore_target_temperature_snapshot(
                hass,
                entry_id,
                data.thermostat_entity_id,
            )
            if not restored:
                _LOGGER.debug(
                    "Finish boost target-temperature restore for %s did not apply a snapshot "
                    "(override_active=%s, has_scheduler_snapshot=%s)",
                    entry_id,
                    schedule_override_active,
                    has_scheduler_snapshot,
                )
            else:
                _LOGGER.debug(
                    "Finish boost target-temperature restore applied for %s",
                    entry_id,
                )
            return

        _LOGGER.debug(
            "Finish boost for %s selecting scheduler restore path "
            "(timer_expired_while_offline=%s)",
            entry_id,
            expired_while_offline,
        )
        pre_restore_temp_applied = bool(
            await async_restore_target_temperature_snapshot(
                hass,
                entry_id,
                data.thermostat_entity_id,
            )
        )
        _LOGGER.debug(
            "Finish boost for %s pre-restore temperature step: "
            "stored_temperature_applied=%s",
            entry_id,
            pre_restore_temp_applied,
        )
        await async_restore_scheduler_snapshot(hass, entry_id)
        _LOGGER.debug(
            "Finish boost for %s invoked scheduler restore "
            "(completion may be deferred/retried; timer_expired_while_offline=%s)",
            entry_id,
            expired_while_offline,
        )
    finally:
        finish_in_progress.discard(entry_id)


@callback
def _is_switch_on(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> bool:
    entity_id = _get_entity_id(hass, entry_id, unique_id_suffix)
    if not entity_id:
        return False
    state = hass.states.get(entity_id)
    return state is not None and state.state == STATE_ON
