import pytest

from routing_build.osm import car_direction

# Cases follow features/car/oneway.feature of OSRM (BSD-2-Clause,
# Copyright (c) 2017, Project OSRM contributors)


@pytest.mark.parametrize(
    ("tags", "cls", "expected"),
    [
        ({}, "primary", (True, True)),
        ({"oneway": "yes"}, "primary", (True, False)),
        ({"oneway": "1"}, "primary", (True, False)),
        ({"oneway": "true"}, "primary", (True, False)),
        ({"oneway": "-1"}, "primary", (False, True)),
        ({"oneway": "no"}, "primary", (True, True)),
        ({}, "motorway", (True, False)),
        ({"oneway": "no"}, "motorway", (True, True)),
        ({"junction": "roundabout"}, "primary", (True, False)),
        ({"junction": "roundabout", "oneway": "no"}, "primary", (True, True)),
    ],
)
def test_car_direction(tags, cls, expected):
    assert car_direction(tags, cls) == expected
