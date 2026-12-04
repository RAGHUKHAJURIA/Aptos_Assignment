CREATE TABLE destinations (
  id text COLLATE "C" PRIMARY KEY
);
INSERT INTO destinations(id) VALUES ('DEFAULT');

CREATE TABLE node_distances (
  destination_id text COLLATE "C" NOT NULL REFERENCES destinations(id),
  node_id text COLLATE "C" NOT NULL REFERENCES fulfilment_nodes(id),
  distance_km double precision NOT NULL CHECK (distance_km >= 0 AND distance_km < 'Infinity'::float8),
  PRIMARY KEY (destination_id, node_id)
);

-- Explicit migration default for existing Phase 1/2 nodes; fixtures can replace it.
INSERT INTO node_distances(destination_id,node_id,distance_km)
SELECT 'DEFAULT',id,100 FROM fulfilment_nodes;
