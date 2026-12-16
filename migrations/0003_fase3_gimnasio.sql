-- Fase 3: gimnasio completo.
-- Ideas tomadas de GymMane, openGym e Ironvellum (código propio, sin copiar
-- el suyo, que es GPL/AGPL): registro serie a serie con RIR, tipos de serie,
-- ejercicio de reserva, progresión por ejercicio, 1RM estimado, volumen y
-- fatiga por grupo muscular. La movilidad no cuenta como fuerza.

CREATE TABLE IF NOT EXISTS exercises (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  muscle TEXT NOT NULL,
  equipment TEXT,
  source TEXT NOT NULL DEFAULT 'Catálogo inicial',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS routines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS routine_exercises (
  routine_id INTEGER NOT NULL REFERENCES routines(id),
  exercise_id INTEGER NOT NULL REFERENCES exercises(id),
  sort INTEGER NOT NULL DEFAULT 0,
  target_sets INTEGER NOT NULL DEFAULT 3,
  reps_min INTEGER NOT NULL DEFAULT 6,
  reps_max INTEGER NOT NULL DEFAULT 10,
  target_rir REAL NOT NULL DEFAULT 2,
  rest_secs INTEGER NOT NULL DEFAULT 90,
  backup_exercise_id INTEGER REFERENCES exercises(id),
  PRIMARY KEY (routine_id, exercise_id)
);

CREATE TABLE IF NOT EXISTS gym_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  routine_id INTEGER REFERENCES routines(id),
  name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS gym_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES gym_sessions(id),
  exercise_id INTEGER NOT NULL REFERENCES exercises(id),
  kind TEXT NOT NULL DEFAULT 'normal' CHECK (kind IN ('calentamiento', 'normal', 'drop', 'fallo')),
  weight_kg REAL CHECK (weight_kg >= 0),
  reps INTEGER CHECK (reps >= 0),
  rir REAL CHECK (rir >= 0 AND rir <= 10),
  seconds INTEGER CHECK (seconds >= 0),
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO exercises (name, muscle, equipment) VALUES
  ('Sentadilla con barra', 'Cuádriceps', 'Barra'),
  ('Prensa de piernas', 'Cuádriceps', 'Máquina'),
  ('Sentadilla goblet', 'Cuádriceps', 'Mancuerna'),
  ('Extensión de cuádriceps', 'Cuádriceps', 'Máquina'),
  ('Peso muerto rumano', 'Isquios y glúteo', 'Barra'),
  ('Peso muerto convencional', 'Isquios y glúteo', 'Barra'),
  ('Hip thrust', 'Glúteo', 'Barra'),
  ('Puente de glúteo', 'Glúteo', 'Peso corporal'),
  ('Zancada búlgara', 'Cuádriceps', 'Mancuernas'),
  ('Step-up', 'Cuádriceps', 'Mancuernas'),
  ('Curl femoral tumbado', 'Isquios', 'Máquina'),
  ('Abducción de cadera', 'Glúteo medio', 'Polea o máquina'),
  ('Gemelo de pie', 'Gemelo', 'Máquina'),
  ('Gemelo sentado', 'Gemelo', 'Máquina'),
  ('Press banca', 'Pecho', 'Barra'),
  ('Press inclinado con mancuernas', 'Pecho', 'Mancuernas'),
  ('Flexiones', 'Pecho', 'Peso corporal'),
  ('Remo con barra', 'Espalda', 'Barra'),
  ('Remo en polea sentado', 'Espalda', 'Polea'),
  ('Jalón al pecho', 'Espalda', 'Polea'),
  ('Dominadas', 'Espalda', 'Peso corporal'),
  ('Press militar', 'Hombro', 'Barra o mancuernas'),
  ('Elevaciones laterales', 'Hombro', 'Mancuernas'),
  ('Face pull', 'Hombro posterior', 'Polea'),
  ('Curl de bíceps', 'Bíceps', 'Mancuernas'),
  ('Tríceps en polea', 'Tríceps', 'Polea'),
  ('Plancha', 'Core', 'Peso corporal'),
  ('Dead bug', 'Core', 'Peso corporal'),
  ('Pallof press', 'Core', 'Polea o banda'),
  ('Sentadilla peso corporal', 'Cuádriceps', 'Peso corporal'),
  ('Zancada inversa', 'Cuádriceps', 'Peso corporal o mancuernas');

INSERT OR IGNORE INTO routines (name, description) VALUES
  ('Fuerza A · Piernas y core', 'Sesión principal de pierna para ciclista. Lejos de la salida larga.'),
  ('Fuerza B · Torso y core', 'Empuje, tirón y core. Interfiere poco con la bici.'),
  ('Mantenimiento en casa', 'Sin material, para semanas de carga o viaje.');

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 1, 4, 5, 8, 2, 180, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza A · Piernas y core' AND e.name = 'Sentadilla con barra' AND b.name = 'Prensa de piernas';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 2, 3, 6, 10, 2, 150, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza A · Piernas y core' AND e.name = 'Peso muerto rumano' AND b.name = 'Hip thrust';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 3, 3, 8, 12, 2, 120, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza A · Piernas y core' AND e.name = 'Zancada búlgara' AND b.name = 'Step-up';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 4, 3, 10, 15, 1, 90, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza A · Piernas y core' AND e.name = 'Gemelo de pie' AND b.name = 'Gemelo sentado';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 5, 3, 1, 1, 2, 60, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza A · Piernas y core' AND e.name = 'Plancha' AND b.name = 'Dead bug';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 1, 4, 6, 10, 2, 150, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza B · Torso y core' AND e.name = 'Press banca' AND b.name = 'Press inclinado con mancuernas';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 2, 4, 6, 10, 2, 150, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza B · Torso y core' AND e.name = 'Remo con barra' AND b.name = 'Remo en polea sentado';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 3, 3, 8, 12, 2, 120, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza B · Torso y core' AND e.name = 'Jalón al pecho' AND b.name = 'Dominadas';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 4, 3, 6, 10, 2, 120, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza B · Torso y core' AND e.name = 'Press militar' AND b.name = 'Elevaciones laterales';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 5, 3, 10, 14, 2, 60, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Fuerza B · Torso y core' AND e.name = 'Pallof press' AND b.name = 'Dead bug';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 1, 3, 12, 20, 2, 60, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Mantenimiento en casa' AND e.name = 'Sentadilla peso corporal' AND b.name = 'Zancada inversa';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 2, 3, 12, 20, 2, 60, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Mantenimiento en casa' AND e.name = 'Puente de glúteo' AND b.name = 'Hip thrust';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 3, 3, 8, 20, 2, 90, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Mantenimiento en casa' AND e.name = 'Flexiones' AND b.name = 'Press banca';

INSERT OR IGNORE INTO routine_exercises
  (routine_id, exercise_id, sort, target_sets, reps_min, reps_max, target_rir, rest_secs, backup_exercise_id)
SELECT r.id, e.id, 4, 3, 8, 12, 2, 60, b.id
FROM routines r, exercises e, exercises b
WHERE r.name = 'Mantenimiento en casa' AND e.name = 'Dead bug' AND b.name = 'Plancha';
