"""ASGI entry point: `uvicorn brains.main:app`."""

import logging
import os

from .api.app import create_app
from .logs import configure

configure(os.environ.get("BRAINS_LOG_LEVEL", "INFO"))
app = create_app()
logging.getLogger("brains").info("Dot.Brains started")
