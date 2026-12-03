"""Config flow for Thermostat Boost."""

from __future__ import annotations

from typing import Iterable

import voluptuous as vol

from homeassistant import config_entries
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.selector import selector

from .const import (
    CONF_CALL_FOR_HEAT_ENABLED,
    CONF_ENTRY_TYPE,
    CONF_THERMOSTAT,
    CONF_TRACK_ON_DEVICE_CHANGES,
    DOMAIN,
    ENTRY_TYPE_AGGREGATE,
    ENTRY_TYPE_THERMOSTAT,
)


def _climate_entity_ids(hass: HomeAssistant) -> list[str]:
    """Return all climate entity ids, sorted."""
    entity_reg = er.async_get(hass)
    entity_ids: set[str] = {
        entry.entity_id
        for entry in entity_reg.entities.values()
        if entry.domain == "climate"
    }

    # Include any climate entities not in the registry (rare, but possible).
    entity_ids.update(state.entity_id for state in hass.states.async_all("climate"))

    return sorted(entity_ids)


def _friendly_name(hass: HomeAssistant, entity_id: str) -> str:
    """Return a friendly name for the entity if available."""
    state = hass.states.get(entity_id)
    if state is None:
        return entity_id
    return state.attributes.get("friendly_name", entity_id)


def _available_thermostats(
    hass: HomeAssistant, configured: Iterable[str]
) -> list[dict]:
    """Return available thermostat selector options, sorted."""
    configured_set = set(configured)
    entity_ids = [
        entity_id
        for entity_id in _climate_entity_ids(hass)
        if entity_id not in configured_set
    ]
    options = [
        {"value": entity_id, "label": _friendly_name(hass, entity_id)}
        for entity_id in entity_ids
    ]
    return sorted(options, key=lambda opt: (opt["label"].lower(), opt["value"]))


class ThermostatBoostConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle a config flow for Thermostat Boost."""

    VERSION = 2

    @callback
    def _configured_thermostats(self) -> set[str]:
        return {
            entry.data[CONF_THERMOSTAT]
            for entry in self._async_current_entries()
            if CONF_THERMOSTAT in entry.data
        }

    @callback
    def _aggregate_entry_exists(self) -> bool:
        return any(
            entry.data.get(CONF_ENTRY_TYPE) == ENTRY_TYPE_AGGREGATE
            for entry in self._async_current_entries()
        )

    async def async_step_user(self, user_input: dict | None = None):
        """Handle the initial step."""
        if user_input is not None:
            return await self.async_step_thermostat(user_input)

        options = _available_thermostats(self.hass, self._configured_thermostats())
        if not options:
            return self.async_abort(reason="no_thermostats")

        data_schema = vol.Schema(
            {
                vol.Required(CONF_THERMOSTAT): selector(
                    {
                        "select": {
                            "options": options,
                            "mode": "dropdown",
                        }
                    }
                ),
                vol.Optional(CONF_CALL_FOR_HEAT_ENABLED, default=False): bool,
                vol.Optional(CONF_TRACK_ON_DEVICE_CHANGES, default=False): bool,
            }
        )
        return self.async_show_form(step_id="user", data_schema=data_schema)

    async def async_step_thermostat(self, user_input: dict | None = None):
        """Create a thermostat entry."""
        if user_input is None:
            return self.async_abort(reason="no_thermostats")

        thermostat = user_input[CONF_THERMOSTAT]
        await self.async_set_unique_id(thermostat)
        self._abort_if_unique_id_configured()
        title = _friendly_name(self.hass, thermostat)
        return self.async_create_entry(
            title=title,
            data={
                CONF_ENTRY_TYPE: ENTRY_TYPE_THERMOSTAT,
                CONF_THERMOSTAT: thermostat,
            },
            # call_for_heat_enabled and track_on_device_changes live in
            # options (not data) so they can be changed via a reconfigure
            # flow without the user having to remove and re-add the entry.
            options={
                CONF_CALL_FOR_HEAT_ENABLED: bool(
                    user_input.get(CONF_CALL_FOR_HEAT_ENABLED, False)
                ),
                CONF_TRACK_ON_DEVICE_CHANGES: bool(
                    user_input.get(CONF_TRACK_ON_DEVICE_CHANGES, False)
                ),
            },
        )

    async def async_step_reconfigure(self, user_input: dict | None = None):
        """Allow the user to change the two toggle settings for an existing entry."""
        if user_input is not None:
            return self.async_update_reload_and_abort(
                self._get_reconfigure_entry(),
                options={
                    CONF_CALL_FOR_HEAT_ENABLED: bool(
                        user_input.get(CONF_CALL_FOR_HEAT_ENABLED, False)
                    ),
                    CONF_TRACK_ON_DEVICE_CHANGES: bool(
                        user_input.get(CONF_TRACK_ON_DEVICE_CHANGES, False)
                    ),
                },
            )

        entry = self._get_reconfigure_entry()
        # Prefer options (new location); fall back to data for entries that
        # haven't been migrated yet (async_migrate_entry will catch them on
        # the next restart, but reconfigure may run before that).
        current_cfh = entry.options.get(
            CONF_CALL_FOR_HEAT_ENABLED,
            entry.data.get(CONF_CALL_FOR_HEAT_ENABLED, False),
        )
        current_tod = entry.options.get(
            CONF_TRACK_ON_DEVICE_CHANGES,
            entry.data.get(CONF_TRACK_ON_DEVICE_CHANGES, False),
        )
        data_schema = vol.Schema(
            {
                vol.Optional(CONF_CALL_FOR_HEAT_ENABLED, default=current_cfh): bool,
                vol.Optional(CONF_TRACK_ON_DEVICE_CHANGES, default=current_tod): bool,
            }
        )
        return self.async_show_form(
            step_id="reconfigure", data_schema=data_schema
        )

    async def async_step_aggregate_auto(self, user_input: dict | None = None):
        """Create the aggregate call-for-heat entry automatically."""
        if self._aggregate_entry_exists():
            return self.async_abort(reason="already_configured")

        await self.async_set_unique_id(ENTRY_TYPE_AGGREGATE)
        self._abort_if_unique_id_configured()
        return self.async_create_entry(
            title="Call for Heat",
            data={CONF_ENTRY_TYPE: ENTRY_TYPE_AGGREGATE},
        )
