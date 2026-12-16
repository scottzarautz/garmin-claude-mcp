-- Fase 1: datos propios y confianza.
-- Reglas de esta fase: ningún valor subjetivo viene precargado, cada dato
-- externo guardado lleva fuente y hora de captura, y el FTP tiene un único
-- valor vigente con historial completo de cambios.

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  source TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ftp_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ftp_w INTEGER NOT NULL CHECK (ftp_w BETWEEN 80 AND 450),
  effective_from TEXT NOT NULL,
  source TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  UNIQUE (date, source, kind)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details_json TEXT
);

-- Subjetivo diario: todos los campos nacen vacíos a propósito.
CREATE TABLE IF NOT EXISTS daily_subjective (
  date TEXT PRIMARY KEY,
  energia INTEGER CHECK (energia BETWEEN 1 AND 10),
  piernas INTEGER CHECK (piernas BETWEEN 1 AND 10),
  sueno INTEGER CHECK (sueno BETWEEN 1 AND 10),
  animo INTEGER CHECK (animo BETWEEN 1 AND 10),
  hambre INTEGER CHECK (hambre BETWEEN 1 AND 10),
  dolor TEXT,
  enfermedad INTEGER CHECK (enfermedad IN (0, 1)),
  nota TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weight_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  kg REAL NOT NULL CHECK (kg BETWEEN 30 AND 250),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Base del diario de comida (fase 2). Un alimento con 0 kcal no puede
-- guardarse: era uno de los fallos de la app anterior.
CREATE TABLE IF NOT EXISTS food_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  meal TEXT NOT NULL,
  name TEXT NOT NULL,
  grams REAL,
  kcal REAL NOT NULL CHECK (kcal > 0),
  carbs_g REAL CHECK (carbs_g >= 0),
  protein_g REAL CHECK (protein_g >= 0),
  fat_g REAL CHECK (fat_g >= 0),
  fiber_g REAL CHECK (fiber_g >= 0),
  sodium_mg REAL CHECK (sodium_mg >= 0),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS water_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  ml INTEGER NOT NULL CHECK (ml > 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habit_log (
  date TEXT NOT NULL,
  habit TEXT NOT NULL,
  done INTEGER NOT NULL CHECK (done IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (date, habit)
);

-- Estado inicial observado en la auditoría del 2026-12-16. El FTP de 201 W
-- queda como provisional hasta que el usuario lo confirme o lo cambie; el
-- eFTP de intervals.icu se guarda aparte, no se mezcla con el FTP vigente.
INSERT OR IGNORE INTO settings (key, value, source, updated_at) VALUES
  ('ftp_w', '201', 'The Wolf Race (artifact de Claude), auditoría 2026-12-16', '2026-12-16T18:00:00Z'),
  ('ftp_status', 'pendiente_confirmar', 'Auditoría 2026-12-16: intervals.icu estima 227 W', '2026-12-16T18:00:00Z'),
  ('eftp_intervals_w', '227', 'intervals.icu, observado 2026-12-16', '2026-12-16T18:00:00Z'),
  ('timezone', 'Europe/Madrid', 'Usuario', '2026-12-16T18:00:00Z');

INSERT INTO ftp_history (ftp_w, effective_from, source, note, created_at)
SELECT 201, '2026-12-16', 'The Wolf Race (artifact de Claude)',
       'Valor provisional importado en la auditoría. Pendiente de confirmar frente al eFTP de 227 W de intervals.icu.',
       '2026-12-16T18:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM ftp_history);
