"""Settings the API services share (read from the environment)."""

import os


def allowed_origins() -> list[str]:
    """The browser origins CORS accepts: ALLOWED_ORIGINS, comma separated."""
    raw = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000")
    return [o.strip() for o in raw.split(",") if o.strip()]
