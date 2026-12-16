-- Fase 5: carrera W300. Datos iniciales de la auditoría, todos editables y
-- marcados como provisionales hasta confirmar recorrido y datos oficiales.

CREATE TABLE IF NOT EXISTS race_checklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  item TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  note TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  UNIQUE (category, item)
);

CREATE TABLE IF NOT EXISTS tolerance_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  product TEXT NOT NULL,
  dose TEXT,
  score INTEGER CHECK (score BETWEEN 1 AND 5),
  symptoms TEXT,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value, source, updated_at) VALUES
  ('race_name', 'W300', 'Auditoría 2026-12-16', '2026-12-16T18:00:00Z'),
  ('race_date', '2027-05-21', 'The Wolf Race, auditoría 2026-12-16. Confirmar fecha oficial.', '2026-12-16T18:00:00Z'),
  ('race_start', '22:00', 'The Wolf Race, auditoría 2026-12-16', '2026-12-16T18:00:00Z'),
  ('race_distance_km', '310.7', 'GPX 2026 en The Wolf Race. Confirmar recorrido 2027.', '2026-12-16T18:00:00Z'),
  ('race_elevation_m', '4246', 'GPX 2026 en The Wolf Race', '2026-12-16T18:00:00Z'),
  ('race_target_hours', '13.78', 'Objetivo 13 h 47 en The Wolf Race', '2026-12-16T18:00:00Z'),
  ('race_carbs_g_h', '80', 'The Wolf Race, auditoría 2026-12-16', '2026-12-16T18:00:00Z'),
  ('race_fluid_l_h', '0.6', 'The Wolf Race, auditoría 2026-12-16', '2026-12-16T18:00:00Z'),
  ('race_sodium_mg_l', '700', 'Valor de partida editable, ajustar con tasa de sudoración', '2026-12-16T18:00:00Z'),
  ('race_caffeine_mg', '200', 'Valor de partida editable', '2026-12-16T18:00:00Z');

INSERT OR IGNORE INTO race_checklist (category, item, sort) VALUES
  ('Bici', 'Cadena revisada o nueva', 1),
  ('Bici', 'Cubiertas y presión según terreno', 2),
  ('Bici', 'Pastillas de freno', 3),
  ('Bici', 'Sellante y mechas tubeless', 4),
  ('Luces', 'Luz delantera principal cargada', 1),
  ('Luces', 'Segunda luz de reserva', 2),
  ('Luces', 'Luz trasera y repuesto', 3),
  ('Luces', 'Powerbank y cables', 4),
  ('Reparación', 'Cámara de repuesto', 1),
  ('Reparación', 'Bomba o CO2 probados', 2),
  ('Reparación', 'Multiherramienta y tronchacadenas', 3),
  ('Reparación', 'Eslabón rápido', 4),
  ('Ropa', 'Capas para noche y amanecer', 1),
  ('Ropa', 'Chubasquero', 2),
  ('Ropa', 'Guantes de repuesto', 3),
  ('Seguridad', 'GPS con ruta cargada', 1),
  ('Seguridad', 'Móvil cargado y cobertura revisada', 2),
  ('Seguridad', 'Dinero y documentación', 3),
  ('Nutrición', 'Geles y barritas contados por horas', 1),
  ('Nutrición', 'Sales e isotónico', 2),
  ('Nutrición', 'Cafeína planificada por hora', 3),
  ('Nutrición', 'Plan de relleno de bidones', 4);
