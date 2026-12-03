"""Sensor platform for Thermostat Boost."""

from __future__ import annotations

from datetime import datetime, timedelta
import logging
from typing import Callable

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import (
    STATE_ON,
    STATE_UNAVAILABLE,
    STATE_UNKNOWN,
    UnitOfTemperature,
)
from homeassistant.core import HomeAssistant, Context, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.helpers.restore_state import RestoreEntity
from homeassistant.util import dt as dt_util

try:
    from homeassistant.helpers.service import async_set_service_schema
except ImportError:  # pragma: no cover - compatibility guard for older HA cores
    async_set_service_schema = None

from .boost_actions import (
    async_create_scheduler_scene,
    async_finish_boost_for_entry,
    async_register_external_ignore_context,
    async_register_external_temperature_monitor,
    async_store_target_temperature_snapshot,
)
from .binary_sensor import async_set_boost_active_state
from .number import _dynamic_boost_temperature_bounds
from .const import (
    DOMAIN,
    DURATION_OPTION_NONE,
    DURATION_OPTIONS,
    SERVICE_START_BOOST,
    UNIQUE_ID_BOOST_ACTIVE,
    UNIQUE_ID_BOOST_DURATION,
    UNIQUE_ID_BOOST_FINISH,
    UNIQUE_ID_BOOST_TEMPERATURE,
    UNIQUE_ID_CALL_FOR_HEAT_ENABLED,
    UNIQUE_ID_SCHEDULE_OVERRIDE,
)
from .entity_base import (
    ThermostatBoostEntity,
    ThermostatEntryData,
    get_thermostat_entry_data,
)
from .scheduler_utils import get_scheduler_switches_for_thermostat
from .timer_manager import async_get_timer_registry

_LOGGER = logging.getLogger(__name__)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up sensor entities for Thermostat Boost."""
    data = entry.runtime_data
    async_add_entities([BoostFinishSensor(hass, entry, data)])

    # start_boost/finish_boost are registered once in __init__.py's
    # async_setup, not here - that function always runs before any entry's
    # async_setup_entry, so the services are guaranteed to already exist by
    # this point.
    _async_update_start_boost_service_schema(hass)

    @callback
    def _async_handle_thermostat_state_change(_event) -> None:
        _async_update_start_boost_service_schema(hass)

    entry.async_on_unload(
        async_track_state_change_event(
            hass,
            [data.thermostat_entity_id],
            _async_handle_thermostat_state_change,
        )
    )


class BoostFinishSensor(ThermostatBoostEntity, SensorEntity, RestoreEntity):
    """Sensor representing the boost finish date/time."""


    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, data: ThermostatEntryData
    ) -> None:
        super().__init__(
            hass,
            entry,
            data,
            translation_key="boost_finish",
            unique_id_suffix=UNIQUE_ID_BOOST_FINISH,
        )
        # "Inactive" is a deliberately unrecognised string state for
        # SensorDeviceClass.TIMESTAMP. HA's tile card applies a color
        # override (green, red, etc.) only when the entity is in the
        # "active" class, which it reaches via recognised active states.
        # An unrecognised string keeps the tile in a neutral state where the
        # color override IS applied as a static accent - critical for the
        # Start Boost and Cancel Boost coloured buttons in the popup.
        # Using None here (which HA renders as "unknown") broke those
        # colours because "unknown" IS a recognised inactive state and
        # suppresses the color override.
        self._native_value = "Inactive"
        self._attr_extra_state_attributes = {"status": "Inactive"}
        self._timer = None
        self._remove_listener: Callable[[], None] | None = None

    async def async_added_to_hass(self) -> None:
        """Restore state on startup and attach timer listeners."""
        await super().async_added_to_hass()
        restored_end: datetime | None = None
        if (state := await self.async_get_last_state()) is not None:
            if state.state not in (STATE_UNKNOWN, STATE_UNAVAILABLE):
                parsed = dt_util.parse_datetime(state.state)
                if parsed is not None:
                    self._native_value = parsed
                    restored_end = dt_util.as_utc(parsed)
                # else: unparseable restored state - leave
                # self._native_value as "Inactive"; _handle_timer_update()
                # will overwrite it once the timer is resolved.
            if restored_end is None:
                end_time = state.attributes.get("end_time")
                if isinstance(end_time, str):
                    parsed_end = dt_util.parse_datetime(end_time)
                    if parsed_end is not None:
                        restored_end = dt_util.as_utc(parsed_end)

        registry = await async_get_timer_registry(self.hass)
        self._timer = await registry.async_get_timer(
            self._entry.entry_id,
            self._data.thermostat_entity_id,
            self._data.thermostat_name,
        )
        await self._async_restore_missing_timer(restored_end)
        self._remove_listener = self._timer.add_listener(self._handle_timer_update)
        self._handle_timer_update()

    async def async_will_remove_from_hass(self) -> None:
        """Detach timer listeners."""
        if self._remove_listener is not None:
            self._remove_listener()
            self._remove_listener = None

    @callback
    def _handle_timer_update(self) -> None:
        if self._timer is None:
            return
        snapshot = self._timer.snapshot()
        if snapshot.end is None:
            self._native_value = "Inactive"
            status = "Inactive"
        else:
            self._native_value = snapshot.end
            status = snapshot.status
        self._attr_extra_state_attributes = {
            "status": status,
            "end_time": snapshot.end.isoformat() if snapshot.end else None,
        }
        self.async_write_ha_state()

    @property
    def native_value(self):
        """Return the current value."""
        return self._native_value

    async def _async_restore_missing_timer(self, restored_end: datetime | None) -> None:
        """Recreate timer from restored sensor state if storage was unavailable."""
        if self._timer is None or restored_end is None:
            return
        if self._timer.snapshot().end is not None:
            return
        now = dt_util.utcnow()
        if restored_end <= now:
            return
        await self._timer.async_start(restored_end - now)

    async def async_start_boost(
        self,
        time: dict | str | None = None,
        temperature: float | None = None,
    ) -> None:
        """Start boost: set temperature, start timer, mark active."""
        await async_start_boost_for_entry(
            self.hass, self._entry.entry_id, time=time, temperature=temperature
        )

    async def async_finish_boost(self) -> None:
        """Finish boost: clear timer, reset temperature, mark inactive."""
        await async_finish_boost_for_entry(self.hass, self._entry.entry_id)


@callback
def _get_entity_id(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> str | None:
    entity_reg = er.async_get(hass)
    unique_id = f"{entry_id}_{unique_id_suffix}"
    for entry in entity_reg.entities.values():
        if entry.unique_id == unique_id:
            return entry.entity_id
    return None


@callback
def _get_number_value(
    hass: HomeAssistant, entry_id: str, unique_id_suffix: str
) -> float | None:
    entity_id = _get_entity_id(hass, entry_id, unique_id_suffix)
    if not entity_id:
        return None
    state = hass.states.get(entity_id)
    if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
        return None
    try:
        return float(state.state)
    except (TypeError, ValueError):
        return None


@callback
def _get_select_option(
    hass: HomeAssistant, entry_id: str, unique_id_suffix: str
) -> str | None:
    entity_id = _get_entity_id(hass, entry_id, unique_id_suffix)
    if not entity_id:
        return None
    state = hass.states.get(entity_id)
    if state is None or state.state in (STATE_UNKNOWN, STATE_UNAVAILABLE):
        return None
    return state.state


@callback
def _service_temperature_selector_config(
    hass: HomeAssistant,
) -> tuple[float, float, UnitOfTemperature]:
    """Return service temperature selector bounds and unit using boost bounds logic."""
    is_us_customary = hass.config.units.temperature_unit == UnitOfTemperature.FAHRENHEIT
    default_min = 40.0 if is_us_customary else 5.0
    default_max = 80.0 if is_us_customary else 25.0
    unit = (
        UnitOfTemperature.FAHRENHEIT
        if is_us_customary
        else UnitOfTemperature.CELSIUS
    )

    thermostat_entity_ids = [
        config_entry.runtime_data.thermostat_entity_id
        for config_entry in hass.config_entries.async_entries(DOMAIN)
        if config_entry.runtime_data is not None
    ]
    if not thermostat_entity_ids:
        return default_min, default_max, unit

    mins: list[float] = []
    maxs: list[float] = []
    for thermostat_entity_id in thermostat_entity_ids:
        min_temp, max_temp = _dynamic_boost_temperature_bounds(hass, thermostat_entity_id)
        mins.append(min_temp)
        maxs.append(max_temp)

    min_temp = min(mins) if mins else default_min
    max_temp = max(maxs) if maxs else default_max
    if min_temp > max_temp:
        return default_min, default_max, unit
    return min_temp, max_temp, unit


@callback
def _async_update_start_boost_service_schema(hass: HomeAssistant) -> None:
    """Update start_boost service schema with dynamic temperature selector metadata."""
    if async_set_service_schema is None:
        return

    min_temp, max_temp, unit = _service_temperature_selector_config(hass)
    is_fahrenheit = unit == UnitOfTemperature.FAHRENHEIT
    offset_min = -10 if is_fahrenheit else -5
    offset_max = 10 if is_fahrenheit else 5
    async_set_service_schema(
        hass,
        DOMAIN,
        SERVICE_START_BOOST,
        {
            "name": "Start Boost",
            "description": (
                "Set thermostat temperature, start boost timer, and mark boost active."
            ),
            "fields": {
                "device_id": {
                    "name": "Device",
                    "description": "Thermostat Boost device to start.",
                    "required": True,
                    "selector": {
                        "device": {
                            "integration": DOMAIN,
                            "entity": {"domain": "sensor"},
                            "multiple": True,
                        }
                    },
                },
                "time": {
                    "name": "Time",
                    "description": (
                        "Optional. Overrides the Boost Duration dropdown when provided. "
                        "Uses duration selector values (days/hours/minutes/seconds), or "
                        "text in HH:MM:SS or D:HH:MM:SS format. Cannot be zero. The "
                        "dropdown goes up to 4 weeks but longer durations can be set "
                        "here."
                    ),
                    "selector": {
                        "duration": {"allow_negative": False, "enable_day": True},
                    },
                },
                "temperature": {
                    "name": "Target Temperature",
                    "description": (
                        "Optional. Overrides Boost Temperature slider when provided. "
                        "The range available on the slider is derived from all configured thermostats and not just the one you've selected above; the value is "
                        "clamped to the selected thermostat's bounds when you run the action in case you select a temperature that is outside of its configured range."
                    ),
                    "example": 19.5,
                    "selector": {
                        "number": {
                            "min": min_temp,
                            "max": max_temp,
                            "step": 0.5,
                            "mode": "slider",
                            "unit_of_measurement": unit,
                        }
                    },
                },
                "temperature_delta": {
                    "name": "Temperature Offset",
                    "description": (
                        "Optional. Sets each thermostat to its current room temperature "
                        "plus this offset (rounded to the thermostat's setpoint step). "
                        "Uses the target temperature if no room temperature is reported."
                    ),
                    "example": 2,
                    "selector": {
                        "number": {
                            "min": offset_min,
                            "max": offset_max,
                            "step": 0.5,
                            "mode": "slider",
                            "unit_of_measurement": unit,
                        }
                    },
                },
            },
        },
    )


async def async_start_boost_for_entry(
    hass: HomeAssistant,
    entry_id: str,
    *,
    time: dict | str | None = None,
    temperature: float | None = None,
) -> None:
    _LOGGER.debug(
        "Start boost started for %s (requested_time=%s, requested_temperature=%s)",
        entry_id,
        time,
        temperature,
    )

    data = get_thermostat_entry_data(hass, entry_id)
    if not data:
        _LOGGER.debug("Start boost aborted for %s: config entry not found", entry_id)
        raise HomeAssistantError(f"No thermostat_boost entry found for {entry_id}")

    # Resolve temperature and duration before changing anything, so an invalid
    # request leaves the thermostat, snapshots and schedules untouched.
    requested_temperature = temperature
    if requested_temperature is None:
        requested_temperature = _get_number_value(
            hass, entry_id, UNIQUE_ID_BOOST_TEMPERATURE
        )
    if requested_temperature is None:
        _LOGGER.debug(
            "Start boost aborted for %s: no boost temperature value available",
            entry_id,
        )
        raise HomeAssistantError("Unable to determine boost temperature.")

    if time is None:
        option = _get_select_option(hass, entry_id, UNIQUE_ID_BOOST_DURATION)
        minutes = DURATION_OPTIONS.get(option or DURATION_OPTION_NONE, 0)
        if minutes <= 0:
            _LOGGER.debug(
                "Start boost aborted for %s: no boost duration selected (option=%s)",
                entry_id,
                option,
            )
            raise HomeAssistantError(
                "No boost duration selected. Choose a duration or provide time."
            )
        duration = timedelta(minutes=minutes)
    else:
        duration = _parse_duration_value(time)
    _LOGGER.debug(
        "Start boost resolved inputs for %s: temperature=%s, duration=%s",
        entry_id,
        requested_temperature,
        duration,
    )

    registry = await async_get_timer_registry(hass)
    timer = await registry.async_get_timer(
        entry_id,
        data.thermostat_entity_id,
        data.thermostat_name,
    )
    boost_was_active = _is_switch_on(hass, entry_id, UNIQUE_ID_BOOST_ACTIVE)
    schedule_override_active = _is_switch_on(
        hass, entry_id, UNIQUE_ID_SCHEDULE_OVERRIDE
    )
    _LOGGER.debug(
        "Start boost pre-check for %s: boost_was_active=%s, schedule_override_active=%s",
        entry_id,
        boost_was_active,
        schedule_override_active,
    )
    if not boost_was_active:
        scheduler_switches = get_scheduler_switches_for_thermostat(
            hass, data.thermostat_entity_id
        )
        no_schedules_defined = not scheduler_switches
        stored_temperature = await async_store_target_temperature_snapshot(
            hass,
            entry_id,
            data.thermostat_entity_id,
        )
        _LOGGER.debug(
            "Start boost schedule check for %s: "
            "schedule_override_active=%s, no_schedules_detected=%s, "
            "stored_temperature_snapshot=%s",
            entry_id,
            schedule_override_active,
            no_schedules_defined,
            stored_temperature,
        )


    target_temp = float(requested_temperature)
    min_temp, max_temp = _dynamic_boost_temperature_bounds(
        hass, data.thermostat_entity_id
    )
    bounded_target_temp = max(min_temp, min(max_temp, target_temp))
    if bounded_target_temp != target_temp:
        _LOGGER.debug(
            "Start boost requested temperature clamped for %s: requested=%s, "
            "applied=%s, bounds=%s..%s",
            entry_id,
            target_temp,
            bounded_target_temp,
            min_temp,
            max_temp,
        )
    target_temp = bounded_target_temp

    if data.track_on_device_changes:
        _LOGGER.debug(
            "Registering external temperature monitor for %s (%s)",
            entry_id,
            data.thermostat_entity_id,
        )
        await async_register_external_temperature_monitor(
            hass,
            entry_id,
            data.thermostat_entity_id,
            target_temp,
        )

    context = Context()
    async_register_external_ignore_context(hass, entry_id, context.id)
    await hass.services.async_call(
        "climate",
        "set_temperature",
        {
            "entity_id": data.thermostat_entity_id,
            "temperature": target_temp,
        },
        blocking=True,
        context=context,
    )
    _LOGGER.debug(
        "Start boost step complete for %s: target temperature applied "
        "(thermostat=%s, target=%s)",
        entry_id,
        data.thermostat_entity_id,
        target_temp,
    )

    await timer.async_start(duration)
    _LOGGER.debug(
        "Start boost step complete for %s: timer started (end=%s)",
        entry_id,
        timer.snapshot().end,
    )

    async_set_boost_active_state(hass, entry_id, True)
    _LOGGER.debug(
        "Start boost step complete for %s: boost marked active",
        entry_id,
    )

    if not boost_was_active and not schedule_override_active:
        scheduler_switches = await async_create_scheduler_scene(
            hass, entry_id, data.thermostat_entity_id
        )
        if scheduler_switches:
            await hass.services.async_call(
                "switch",
                "turn_off",
                {"entity_id": scheduler_switches},
                blocking=True,
            )
            _LOGGER.debug(
                "Start boost step complete for %s: scheduler state snapshotted and "
                "scheduler switches turned off: %s",
                entry_id,
                scheduler_switches,
            )
        else:
            _LOGGER.debug(
                "Start boost scheduler snapshot step skipped for %s: "
                "no matching scheduler switches found",
                entry_id,
            )


def _parse_duration_value(value) -> timedelta:
    """Parse duration from selector object or HH:MM:SS / D:HH:MM:SS string.

    Rejects zero. In HH:MM:SS hours may exceed 23 (e.g. 48:00:00). In
    D:HH:MM:SS hours must be 0-23.
    """
    format_error = "time must be in HH:MM:SS or D:HH:MM:SS format."
    if isinstance(value, dict):
        duration = timedelta(
            days=int(value.get("days", 0) or 0),
            hours=int(value.get("hours", 0) or 0),
            minutes=int(value.get("minutes", 0) or 0),
            seconds=int(value.get("seconds", 0) or 0),
            milliseconds=int(value.get("milliseconds", 0) or 0),
        )
    elif isinstance(value, str):
        parts = value.strip().split(":")
        if len(parts) not in (3, 4):
            raise HomeAssistantError(format_error)
        try:
            numbers = [int(part) for part in parts]
        except (TypeError, ValueError):
            raise HomeAssistantError(format_error) from None
        if len(numbers) == 4:
            days, hours, minutes, seconds = numbers
            if days < 0 or hours < 0 or hours > 23:
                raise HomeAssistantError(format_error)
        else:
            days = 0
            hours, minutes, seconds = numbers
            if hours < 0:
                raise HomeAssistantError(format_error)
        if minutes < 0 or minutes > 59 or seconds < 0 or seconds > 59:
            raise HomeAssistantError(format_error)
        duration = timedelta(
            days=days, hours=hours, minutes=minutes, seconds=seconds
        )
    else:
        raise HomeAssistantError("time must be a duration selector value.")

    if duration.total_seconds() <= 0:
        raise HomeAssistantError("time cannot be zero.")
    return duration


@callback
def _is_switch_on(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> bool:
    entity_id = _get_entity_id(hass, entry_id, unique_id_suffix)
    if not entity_id:
        return False
    state = hass.states.get(entity_id)
    return state is not None and state.state == STATE_ON
