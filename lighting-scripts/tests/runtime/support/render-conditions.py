#!/usr/bin/env python3
"""Render an automation's template conditions as Home Assistant decides them, for tests/runtime/closeout-r*.test.ts.

Reads one JSON object on stdin: {conditions, trigger, areas, on}. `areas` maps an entity, device or label id to its
area; `on` lists the entities `is_state(..., 'on')` holds for. Prints a JSON list of each template condition's verdict.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'parity'))
from portability import dependencies  # noqa: E402

dependencies()
import jinja2  # noqa: E402
from homeassistant.helpers.template.helpers import result_as_boolean  # noqa: E402

given = json.load(sys.stdin)
environment = jinja2.Environment(extensions=['jinja2.ext.loopcontrols'])
environment.globals.update(
    area_id=lambda lookup: given['areas'].get(lookup),
    is_state=lambda entity, state: state == 'on' and entity in given['on'],
)
verdicts = [result_as_boolean(environment.from_string(condition['value_template']).render(
    trigger=given['trigger'], states={'script': []}).strip())
    for condition in given['conditions'] if condition.get('condition') == 'template']
print(json.dumps(verdicts))
