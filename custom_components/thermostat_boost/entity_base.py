"""Shared entity helpers for Thermostat Boost."""

from __future__ import annotations

from dataclasses import dataclass

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity import Entity

from .const import DOMAIN


# Device info for the integration-wide "Thermostat Boost Call for Heat" device.
AGGREGATE_DEVICE_INFO = {
    "identifiers": {(DOMAIN, "call_for_heat_aggregate")},
    "name": "Thermostat Boost Call for Heat",
    "manufacturer": "Thermostat Boost",
    "model": "Aggregate",
}


@dataclass
class ThermostatEntryData:
    """Runtime data for a single thermostat's Thermostat Boost config entry.

    Stored on ConfigEntry.runtime_data (not hass.data[DOMAIN][entry_id]) so
    it's typed, entry-scoped, and automatically cleared when the entry is
    removed - no manual hass.data bookkeeping needed. call_for_heat_enabled
    and track_on_device_changes are genuinely mutable at runtime (the
    matching switches update them directly, see switch.py); thermostat_name
    and thermostat_entity_id are fixed for the entry's lifetime.

    Aggregate (Call for Heat) config entries have no data of their own and
    their runtime_data is left as None - callers distinguish the two entry
    types via entry.data[CONF_ENTRY_TYPE], same as before this existed.
    """

    thermostat_entity_id: str
    thermostat_name: str
    call_for_heat_enabled: bool
    track_on_device_changes: bool


# A Thermostat Boost config entry, typed to the runtime_data it carries once
# async_setup_entry has run. Aggregate entries keep runtime_data as None.
ThermostatBoostConfigEntry = ConfigEntry[ThermostatEntryData | None]


def get_thermostat_entry_data(
    hass: HomeAssistant, entry_id: str
) -> ThermostatEntryData | None:
    """Return the ThermostatEntryData for an entry_id, or None.

    None covers every "can't use this entry_id" case alike: the entry_id
    doesn't exist, it belongs to an aggregate (Call for Heat) entry, or the
    entry hasn't finished its own async_setup_entry yet. Callers already
    treat "no data" as "nothing to do here" (see boost_actions.py and
    sensor.py), so this single return value is enough - they don't need to
    tell those cases apart.
    """
    entry = hass.config_entries.async_get_entry(entry_id)
    if entry is None:
        return None
    return entry.runtime_data


def get_thermostat_name(hass: HomeAssistant, entity_id: str) -> str:
    """Return a friendly name for the thermostat."""
    state = hass.states.get(entity_id)
    if state is not None:
        friendly = state.attributes.get("friendly_name")
        if friendly:
            return str(friendly)

    # Fallback: derive from entity id.
    if "." in entity_id:
        object_id = entity_id.split(".", 1)[1]
        return object_id.replace("_", " ").title()
    return entity_id


class ThermostatBoostEntity(Entity):
    """Base class for Thermostat Boost entities.

    With has_entity_name=True HA composes the full display name as
    "{device_name}: {entity_name}" where the entity_name comes from the
    translation key.  Entity IDs are stable (they're assigned from the
    unique_id on first registration, not from the name) so existing installs
    keep the same entity IDs after upgrading to this convention.
    """

    _attr_has_entity_name = True
    _attr_entity_registry_visible_default = False

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        data: ThermostatEntryData,
        translation_key: str,
        unique_id_suffix: str,
    ) -> None:
        self.hass = hass
        self._entry = entry
        self._data = data

        self._attr_translation_key = translation_key
        self._attr_unique_id = f"{entry.entry_id}_{unique_id_suffix}"
        self._attr_device_info = {
            "identifiers": {(DOMAIN, data.thermostat_entity_id)},
            "name": data.thermostat_name,
            "manufacturer": "Thermostat Boost",
            "model": "Thermostat",
        }
