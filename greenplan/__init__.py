"""GreenGrid: an AI decision engine for urban tree-planting priority.

Public entry point:

    from greenplan import engine, config
    cfg = config.load_config("config/city.yaml")
    engine.run(cfg)
"""

__version__ = "0.1.0"

# OpenVINO's model converter (pulled in by `import openvino_genai`) sends an
# "ov import" event to Google Analytics through the openvino_telemetry
# package each time the engine starts: a request to the internet, about
# 0.8 s at start on the owner's laptop, from an app that tells its users
# nothing leaves the machine. With the package unimportable, OpenVINO uses
# its own built-in stub, which sends nothing (openvino/tools/ovc/
# telemetry_utils.py falls back on ImportError). Set before anything imports
# OpenVINO; only this engine process is affected.
import sys as _sys
_sys.modules.setdefault("openvino_telemetry", None)
