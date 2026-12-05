"""WSGI entry point (PythonAnywhere, gunicorn): from wsgi import application."""
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from app.server import create_app  # noqa: E402

application = create_app()
