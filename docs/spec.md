# Routing tiles, version 1

Routing tiles hold a road network cut into map tiles, so that a client reads only the part of the network that a search reaches. The format is designed for a shortest-path search (Dijkstra) that runs in a browser or a serverless worker with a few tens of megabytes of memory.

## Archives

A network is a set of [PMTiles v3](https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md) archives that share one tiling:

| Archive | Content |
|---|---|
| `nodes.pmtiles` | Node coordinates |
| `<profile>.pmtiles` | Arcs and travel times for one travel profile, for example `walk`, `bike`, `car` |

- Tiles are Web Mercator tiles at zoom 12 (about 10 km by 8 km at 35° N). `min_zoom` and `max_zoom` are both 12
- Tile type is `0` (unknown). Tile compression is gzip
- A tile that holds no node is absent from every archive

## Nodes

Every node belongs to the tile that contains its coordinates. Inside a tile, nodes are numbered `0 .. n-1`. All archives of a network use the same numbering, so a node is identified by `(tile_id, local)`, where `tile_id` is the PMTiles tile ID of its tile.

A profile tile has the same `n` as the node tile, including nodes that the profile cannot use; such nodes have no arcs.

## Node tile

All integers are little-endian.

| Field | Type | Meaning |
|---|---|---|
| magic | 4 bytes | `QRN1` |
| n | u32 | Number of nodes |
| lon | i32 × n | Longitude in 1e-7 degrees |
| lat | i32 × n | Latitude in 1e-7 degrees |

## Profile tile

| Field | Type | Meaning |
|---|---|---|
| magic | 4 bytes | `QRP1` |
| flags | u32 | Bit 0: the profile is symmetric (every arc can be traveled both ways at the same cost) |
| n | u32 | Number of nodes |
| e | u32 | Number of external nodes |
| ext_tile | u32 × e | Tile ID of each external node |
| ext_local | u32 × e | Local number of each external node in its tile |
| out | section | Arcs leaving each node |
| in | section | Arcs entering each node, stored as arcs leaving the node in the reversed graph. Absent when bit 0 of flags is set; `in` is then the same as `out` |

A section:

| Field | Type | Meaning |
|---|---|---|
| m | u32 | Number of arcs |
| first | u32 × (n + 1) | The arcs of node `v` are `first[v] .. first[v + 1] - 1` |
| head | u32 × m | Target of the arc. A value below `n` is a node of this tile; a value `n + k` is external node `k` |
| time | u16 × m | Travel time in tenths of a second |
| attr | u8 × m | Bit 0: a search may start on this arc |

An arc between two tiles is stored in both tiles: in the `out` section of the tile of its tail and in the `in` section of the tile of its head.

Travel time is part of the data, not of the client. A profile fixes the speeds it assumes, and the producer documents them.

An arc longer than 6,553.5 seconds is split by the producer with intermediate nodes.

## Reading

A search starting at a point:

1. Reads the node and profile tiles around the point and snaps the point to the nearest arc whose attribute allows a start
2. Runs Dijkstra. When it relaxes an arc to an external node, it starts reading that node's tile, and settles the node once the tile has arrived

A search for the area from which a point can be reached (a catchment) uses the `in` sections; a search for the area reachable from a point uses `out`.
