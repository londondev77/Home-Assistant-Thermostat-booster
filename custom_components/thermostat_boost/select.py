"""Select platform for Thermostat Boost."""

from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.restore_state import RestoreEntity

from .const import (
    CONF_ENTRY_TYPE,
    DOMAIN,
    DURATION_OPTION_NONE,
    DURATION_OPTIONS,
    ENTRY_TYPE_AGGREGATE,
    UNIQUE_ID_BOOST_DURATION,
    UNIQUE_ID_MULTI_DURATION,
)
from .entity_base import AGGREGATE_DEVICE_INFO, ThermostatBoostEntity


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up select entities for Thermostat Boost."""
    if entry.data.get(CONF_ENTRY_TYPE) == ENTRY_TYPE_AGGREGATE:
        async_add_entities([MultiBoostDurationSelect()])
        return

    data = hass.data[DOMAIN][entry.entry_id]
    async_add_entities([BoostDurationSelect(hass, entry, data)])


class BoostDurationSelect(ThermostatBoostEntity, SelectEntity, RestoreEntity):
    """Dropdown for choosing the boost duration."""

    _attr_icon = "mdi:av-timer"
    _attr_options = list(DURATION_OPTIONS)

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, data: dict
    ) -> None:
        super().__init__(
            hass,
            entry,
            data,
            entity_name="Boost Duration",
            unique_id_suffix=UNIQUE_ID_BOOST_DURATION,
        )
        self._attr_current_option = DURATION_OPTION_NONE

    async def async_added_to_hass(self) -> None:
        """Restore the last selected option on startup."""
        await super().async_added_to_hass()
        if (state := await self.async_get_last_state()) is not None:
            if state.state in DURATION_OPTIONS:
                self._attr_current_option = state.state

    async def async_select_option(self, option: str) -> None:
        """Change the selected option."""
        self._attr_current_option = option
        self.async_write_ha_state()


class MultiBoostDurationSelect(SelectEntity):
    """Boost duration shared by all multi-thermostat boost cards.

    Not restored on restart: it starts at "Select time".
    """

    _attr_name = "Thermostat Boost All Duration"
    _attr_unique_id = UNIQUE_ID_MULTI_DURATION
    _attr_icon = "mdi:av-timer"
    _attr_has_entity_name = False
    _attr_entity_registry_visible_default = False
    _attr_options = list(DURATION_OPTIONS)
    _attr_device_info = AGGREGATE_DEVICE_INFO

    def __init__(self) -> None:
        self._attr_current_option = DURATION_OPTION_NONE

    async def async_select_option(self, option: str) -> None:
        """Change the selected option."""
        self._attr_current_option = option
        self.async_write_ha_state()
