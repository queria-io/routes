{# 経路タイルのファイルの記録 (data/tiles.csv、main.py が書く)。書いたままの形 #}

select *
from read_csv(
    'data/tiles.csv',
    header = true,
    columns = {
        name: 'varchar', sha256: 'varchar', bytes: 'bigint', osm_timestamp: 'varchar', source_url: 'varchar'
    }
)
