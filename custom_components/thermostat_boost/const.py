"""Constants for the Thermostat Boost integration."""

DOMAIN = "thermostat_boost"
VERSION = "1.7.0"

CONF_THERMOSTAT = "thermostat"
CONF_ENTRY_TYPE = "entry_type"
CONF_CALL_FOR_HEAT_ENABLED = "call_for_heat_enabled"
CONF_TRACK_ON_DEVICE_CHANGES = "track_on_device_changes"

DATA_THERMOSTAT_NAME = "thermostat_name"

EVENT_TIMER_FINISHED = "thermostat_boost_timer_finished"
SERVICE_START_BOOST = "start_boost"
SERVICE_FINISH_BOOST = "finish_boost"

ENTRY_TYPE_THERMOSTAT = "thermostat"
ENTRY_TYPE_AGGREGATE = "aggregate_call_for_heat"

# Legacy (removed in 1.6.0) - kept only so existing entities can be migrated away.
UNIQUE_ID_TIME_SELECTOR = "boost_time_selector"
UNIQUE_ID_BOOST_DURATION = "boost_duration"
# Shared multi-thermostat card inputs (on the Call for Heat aggregate device).
UNIQUE_ID_MULTI_OFFSET = f"{DOMAIN}_all_temperature_offset"
UNIQUE_ID_MULTI_DURATION = f"{DOMAIN}_all_duration"
UNIQUE_ID_BOOST_TEMPERATURE = "boost_temperature"
UNIQUE_ID_BOOST_ACTIVE = "boost_active"
UNIQUE_ID_BOOST_FINISH = "boost_finish"
UNIQUE_ID_SCHEDULE_OVERRIDE = "disable_schedules"
UNIQUE_ID_CALL_FOR_HEAT_ENABLED = "call_for_heat_enabled"
UNIQUE_ID_TRACK_ON_DEVICE_CHANGES = "track_on_device_changes"

# Boost duration dropdown options (label -> minutes), in display order.
# "Select time" means no duration chosen; the dropdown resets to it when a
# boost finishes.
DURATION_OPTION_NONE = "Select time"
DURATION_OPTIONS: dict[str, int] = {
    DURATION_OPTION_NONE: 0,
    "30 mins": 30,
    "1 hour": 60,
    "2 hours": 120,
    "4 hours": 240,
    "8 hours": 480,
    "12 hours": 720,
    "1 day": 1440,
    "2 days": 2880,
    "5 days": 7200,
    "1 week": 10080,
    "2 weeks": 20160,
    "4 weeks": 40320,
}
