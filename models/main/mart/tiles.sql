{# 経路タイル (PMTiles)。1 行が 1 つのアーカイブで、ファイルはアセット #}

select
    name,
    sha256,
    bytes,
    'application/vnd.pmtiles' as media_type,
    osm_timestamp,
    source_url
from {{ ref('stg_tiles') }}
order by name
