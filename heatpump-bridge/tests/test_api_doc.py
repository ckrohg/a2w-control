# @purpose: Keep the machine-consumer guide complete as the API gains routes.
import re
from pathlib import Path

from bridge.api import router


def test_every_api_route_is_documented():
    document = (Path(__file__).resolve().parents[1] / "deploy" / "api-integration.md").read_text(
        encoding="utf-8"
    )
    document = document.replace("{pump_id}", "{id}")
    documented_paths = set(re.findall(r"/api/[^\s?`]+", document))
    route_paths = {route.path.replace("{pump_id}", "{id}") for route in router.routes}

    missing = sorted(route_paths - documented_paths)
    assert not missing, f"API routes missing from deploy/api-integration.md: {missing}"
