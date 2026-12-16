"""Deploy-time Modal configuration shared by the two production apps.

The scaledown window is how long Modal keeps an idle GPU container alive
(and billed) after its last input. Offline simulation of the real
inter-call gaps (2026-12-16) showed warm reuse almost never happens at
beta volume — discover gaps were all over 58 minutes, annotate reuse
only in a deliberate back-to-back burst — so the default is the 2 s
minimum instead of the previous 30 s. Revisit if the timings telemetry
(container_id, warm_container, function_finished_at_ms beside
dispatched_at_ms) shows gaps in the 2-30 s band becoming frequent with
real customer traffic. Emergency rollback needs no code change:
Actions > Deploy > Run workflow on main with scaledown_window=30.
Pushes to main carry no dispatch input and deploy the 2 s fallback,
so the next engine-changing push after a rollback returns to 2 s
unless the default here is changed too.
"""

import os

ENV_FLAG = "SPYGLASS_SCALEDOWN_WINDOW"
DEFAULT_SCALEDOWN_WINDOW = 2
MIN_SCALEDOWN_WINDOW = 2
MAX_SCALEDOWN_WINDOW = 3600


def scaledown_window(env=None):
    """Idle seconds before Modal scales a container to zero.

    Read once at deploy time (the decorators evaluate it locally when
    `modal deploy` runs). Unset or empty means the default; anything
    outside 2-3600 or not an integer refuses the deploy instead of
    silently shipping a window nobody chose.
    """
    env = os.environ if env is None else env
    raw = str(env.get(ENV_FLAG, "")).strip()
    if not raw:
        return DEFAULT_SCALEDOWN_WINDOW
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(
            f"{ENV_FLAG} must be an integer number of seconds, got {raw!r}"
        ) from None
    if not MIN_SCALEDOWN_WINDOW <= value <= MAX_SCALEDOWN_WINDOW:
        raise ValueError(
            f"{ENV_FLAG} must be between {MIN_SCALEDOWN_WINDOW} and "
            f"{MAX_SCALEDOWN_WINDOW} seconds, got {value}"
        )
    return value
