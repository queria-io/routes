import sys, osmium
src, dst = sys.argv[1], sys.argv[2]
W, S, E, N = map(float, sys.argv[3].split(","))
inside = lambda l: l.valid() and W <= l.lon <= E and S <= l.lat <= N
ways = set()
with osmium.BackReferenceWriter(dst, ref_src=src, overwrite=True) as out:
    for o in osmium.FileProcessor(src).with_locations():
        if o.is_way() and "highway" in o.tags and any(inside(n.location) for n in o.nodes):
            ways.add(o.id); out.add(o)
        elif o.is_relation() and o.tags.get("type") == "restriction" and all(
            m.type != "w" or m.ref in ways for m in o.members):
            out.add(o)
