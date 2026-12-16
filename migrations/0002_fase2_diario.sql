-- Fase 2: diario de comida, agua y hábitos.
-- El catálogo guarda valores por 100 g con su fuente; ningún alimento puede
-- tener 0 kcal. Los objetivos son editables y quedan marcados como
-- provisionales hasta que el usuario los ajuste.

CREATE TABLE IF NOT EXISTS foods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  kcal_100 REAL NOT NULL CHECK (kcal_100 > 0),
  carbs_100 REAL NOT NULL CHECK (carbs_100 >= 0),
  protein_100 REAL NOT NULL CHECK (protein_100 >= 0),
  fat_100 REAL NOT NULL CHECK (fat_100 >= 0),
  fiber_100 REAL CHECK (fiber_100 >= 0),
  sodium_100_mg REAL CHECK (sodium_100_mg >= 0),
  favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habit_defs (
  habit TEXT PRIMARY KEY,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

-- Valores genéricos aproximados (referencias tipo USDA) para arrancar.
-- Son editables: la etiqueta de cada producto manda sobre esta tabla.
INSERT OR IGNORE INTO foods (name, kcal_100, carbs_100, protein_100, fat_100, fiber_100, sodium_100_mg, source, created_at) VALUES
  ('Avena', 389, 66, 17, 7, 11, 2, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Arroz blanco cocido', 130, 28, 2.7, 0.3, 0.4, 1, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Pasta cocida', 158, 31, 5.8, 0.9, 1.8, 1, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Patata cocida', 87, 20, 1.9, 0.1, 1.8, 5, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Pan integral', 247, 41, 13, 4.2, 7, 400, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Huevo', 143, 1.1, 13, 9.5, 0, 142, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Leche entera', 61, 4.8, 3.2, 3.3, 0, 43, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Yogur griego natural', 97, 3.6, 9, 5, 0, 36, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Pechuga de pollo', 165, 0, 31, 3.6, 0, 74, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Atún en lata al natural', 116, 0, 26, 1, 0, 400, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Salmón', 208, 0, 20, 13, 0, 59, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Carne picada de ternera', 250, 0, 26, 15, 0, 72, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Queso fresco batido 0%', 57, 4, 10, 0.2, 0, 45, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Jamón cocido', 145, 1.5, 21, 6, 0, 1200, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Plátano', 89, 23, 1.1, 0.3, 2.6, 1, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Manzana', 52, 14, 0.3, 0.2, 2.4, 1, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Aceite de oliva', 884, 0, 0, 100, 0, 0, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Frutos secos mezclados', 607, 21, 20, 54, 7, 5, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Miel', 304, 82, 0.3, 0, 0.2, 4, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Barrita energética', 400, 70, 6, 10, 3, 150, 'Valor genérico aproximado, revisar etiqueta', '2026-12-16T18:00:00Z'),
  ('Gel energético', 250, 62, 0, 0, 0, 100, 'Valor genérico aproximado, revisar etiqueta', '2026-12-16T18:00:00Z'),
  ('Bebida isotónica', 26, 6.5, 0, 0, 0, 46, 'Valor genérico aproximado, revisar etiqueta', '2026-12-16T18:00:00Z'),
  ('Lentejas cocidas', 116, 20, 9, 0.4, 8, 2, 'Valor genérico aproximado', '2026-12-16T18:00:00Z'),
  ('Verdura mezclada', 35, 7, 2, 0.3, 3, 30, 'Valor genérico aproximado', '2026-12-16T18:00:00Z');

INSERT OR IGNORE INTO habit_defs (habit, sort) VALUES
  ('Proteína en cada comida', 1),
  ('Fruta o verdura en cada comida', 2),
  ('Movilidad 10 minutos', 3),
  ('Sin alcohol', 4),
  ('En la cama antes de las 23:30', 5);

-- Objetivo base de día de descanso observado en la auditoría, provisional.
-- El objetivo del día = base + gasto real del entreno ya realizado, con la
-- proteína fija por kg y el resto en hidratos. Todo editable en la app.
INSERT OR IGNORE INTO settings (key, value, source, updated_at) VALUES
  ('nutrition_base_kcal', '2242', 'The Wolf Race (artifact de Claude), día de descanso, auditoría 2026-12-16. Provisional.', '2026-12-16T18:00:00Z'),
  ('protein_g_per_kg', '2.0', 'Auditoría 2026-12-16: 169 g para 84,3 kg', '2026-12-16T18:00:00Z'),
  ('fat_g', '74', 'The Wolf Race, día de descanso, auditoría 2026-12-16. Provisional.', '2026-12-16T18:00:00Z'),
  ('water_goal_ml', '3000', 'The Wolf Race, auditoría 2026-12-16. Provisional.', '2026-12-16T18:00:00Z');
