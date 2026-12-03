"""Switch platform for Thermostat Boost."""

from __future__ import annotations

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import STATE_ON
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.restore_state import RestoreEntity

from .boost_actions import (
    async_cancel_pending_scheduler_callbacks,
    async_create_scheduler_scene,
    async_restore_scheduler_snapshot,
)
from .const import (
    CONF_CALL_FOR_HEAT_ENABLED,
    CONF_TRACK_ON_DEVICE_CHANGES,
    UNIQUE_ID_CALL_FOR_HEAT_ENABLED,
    UNIQUE_ID_BOOST_ACTIVE,
    UNIQUE_ID_SCHEDULE_OVERRIDE,
    UNIQUE_ID_TRACK_ON_DEVICE_CHANGES,
)
from .entity_base import ThermostatBoostEntity


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up switch entities for Thermostat Boost."""
    data = entry.runtime_data
    async_add_entities(
        [
            ScheduleOverrideSwitch(hass, entry, data),
            CallForHeatEnabledSwitch(hass, entry, data),
            TrackOnDeviceChangesSwitch(hass, entry, data),
        ]
    )


class ScheduleOverrideSwitch(ThermostatBoostEntity, SwitchEntity, RestoreEntity):
    """Switch to suspend thermostat schedules until turned off."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, data: dict
    ) -> None:
        super().__init__(
            hass,
            entry,
            data,
            translation_key="disable_schedules",
            unique_id_suffix=UNIQUE_ID_SCHEDULE_OVERRIDE,
        )
        self._is_on = False

    async def async_added_to_hass(self) -> None:
        """Restore state on startup."""
        await super().async_added_to_hass()
        if (state := await self.async_get_last_state()) is not None:
            self._is_on = state.state == STATE_ON

    @property
    def is_on(self) -> bool:
        """Return true if the switch is on."""
        return self._is_on

    async def async_turn_on(self, **kwargs) -> None:
        """Snapshot current schedules and suspend them."""
        if self._is_on:
            return
        async_cancel_pending_scheduler_callbacks(self.hass, self._entry.entry_id)

        if not _is_switch_on(self.hass, self._entry.entry_id, UNIQUE_ID_BOOST_ACTIVE):
            scheduler_switches = await async_create_scheduler_scene(
                self.hass,
                self._entry.entry_id,
                self._data.thermostat_entity_id,
            )
            if scheduler_switches:
                await self.hass.services.async_call(
                    "switch",
                    "turn_off",
                    {"entity_id": scheduler_switches},
                    blocking=True,
                )

        self._is_on = True
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs) -> None:
        """Restore captured schedules unless a boost is still active."""
        if not self._is_on:
            return

        async_cancel_pending_scheduler_callbacks(self.hass, self._entry.entry_id)
        self._is_on = False
        self.async_write_ha_state()

        if not _is_switch_on(self.hass, self._entry.entry_id, UNIQUE_ID_BOOST_ACTIVE):
            await async_restore_scheduler_snapshot(self.hass, self._entry.entry_id)


class CallForHeatEnabledSwitch(ThermostatBoostEntity, SwitchEntity, RestoreEntity):
    """Switch controlling inclusion in aggregate call-for-heat signal."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, data: dict
    ) -> None:
        super().__init__(
            hass,
            entry,
            data,
            translation_key="call_for_heat_enabled",
            unique_id_suffix=UNIQUE_ID_CALL_FOR_HEAT_ENABLED,
        )
        self._is_on = data.call_for_heat_enabled

    async def async_added_to_hass(self) -> None:
        """Restore state on startup."""
        await super().async_added_to_hass()
        # New entries carry an explicit config default from config flow.
        # For legacy entries (before this field existed), fall back to RestoreEntity.
        if CONF_CALL_FOR_HEAT_ENABLED in self._entry.options:
            self._is_on = bool(self._entry.options.get(CONF_CALL_FOR_HEAT_ENABLED, False))
        elif CONF_CALL_FOR_HEAT_ENABLED in self._entry.data:
            self._is_on = bool(self._entry.data.get(CONF_CALL_FOR_HEAT_ENABLED, False))
            return
        if (state := await self.async_get_last_state()) is not None:
            self._is_on = state.state == STATE_ON

    @property
    def is_on(self) -> bool:
        """Return true if the switch is on."""
        return self._is_on

    async def async_turn_on(self, **kwargs) -> None:
        """Turn the switch on."""
        self._is_on = True
        self._async_persist_call_for_heat_setting()
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs) -> None:
        """Turn the switch off."""
        self._is_on = False
        self._async_persist_call_for_heat_setting()
        self.async_write_ha_state()

    @callback
    def _async_persist_call_for_heat_setting(self) -> None:
        """Persist current call-for-heat preference in runtime data/config entry."""
        # self._data IS self._entry.runtime_data (same object, set once at
        # entry setup) - mutating it directly keeps in-session consumers
        # (e.g. the aggregate Call for Heat binary sensor) in sync.
        self._data.call_for_heat_enabled = self._is_on

        # Persist in entry.options so restart behaviour matches the latest
        # toggle state and the value is accessible via the reconfigure flow.
        new_options = dict(self._entry.options)
        if new_options.get(CONF_CALL_FOR_HEAT_ENABLED) == self._is_on:
            return
        new_options[CONF_CALL_FOR_HEAT_ENABLED] = self._is_on
        self.hass.config_entries.async_update_entry(self._entry, options=new_options)


class TrackOnDeviceChangesSwitch(ThermostatBoostEntity, SwitchEntity, RestoreEntity):
    """Switch controlling whether device-only changes are tracked during boost."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, data: dict
    ) -> None:
        super().__init__(
            hass,
            entry,
            data,
            translation_key="track_on_device_changes",
            unique_id_suffix=UNIQUE_ID_TRACK_ON_DEVICE_CHANGES,
        )
        self._is_on = data.track_on_device_changes

    async def async_added_to_hass(self) -> None:
        """Restore state on startup."""
        await super().async_added_to_hass()
        if CONF_TRACK_ON_DEVICE_CHANGES in self._entry.options:
            self._is_on = bool(
                self._entry.options.get(CONF_TRACK_ON_DEVICE_CHANGES, False)
            )
        elif CONF_TRACK_ON_DEVICE_CHANGES in self._entry.data:
            self._is_on = bool(
                self._entry.data.get(CONF_TRACK_ON_DEVICE_CHANGES, False)
            )
            return
        if (state := await self.async_get_last_state()) is not None:
            self._is_on = state.state == STATE_ON

    @property
    def is_on(self) -> bool:
        """Return true if the switch is on."""
        return self._is_on

    async def async_turn_on(self, **kwargs) -> None:
        """Turn the switch on."""
        self._is_on = True
        self._async_persist_setting()
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs) -> None:
        """Turn the switch off."""
        self._is_on = False
        self._async_persist_setting()
        self.async_write_ha_state()

    @callback
    def _async_persist_setting(self) -> None:
        """Persist current preference in runtime data/config entry."""
        self._data.track_on_device_changes = self._is_on

        new_options = dict(self._entry.options)
        if new_options.get(CONF_TRACK_ON_DEVICE_CHANGES) == self._is_on:
            return
        new_options[CONF_TRACK_ON_DEVICE_CHANGES] = self._is_on
        self.hass.config_entries.async_update_entry(self._entry, options=new_options)


@callback
def _get_entity_id(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> str | None:
    entity_reg = er.async_get(hass)
    unique_id = f"{entry_id}_{unique_id_suffix}"
    for entry in entity_reg.entities.values():
        if entry.unique_id == unique_id:
            return entry.entity_id
    return None


@callback
def _is_switch_on(hass: HomeAssistant, entry_id: str, unique_id_suffix: str) -> bool:
    entity_id = _get_entity_id(hass, entry_id, unique_id_suffix)
    if not entity_id:
        return False
    state = hass.states.get(entity_id)
    return state is not None and state.state == STATE_ON
