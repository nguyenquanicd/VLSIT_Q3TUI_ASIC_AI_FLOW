# Ownership boundaries

Start from the entry screen and trace imports. Routes compose features and shared components. Features may import shared application code; shared code must not import routes or features. Keep reusable application components directly under `<root>/components/`. The configured UI and library paths hold installed controls and their foundations.

Do not introduce a second component registry or copy runtime routing into the app. Gallery and Tweak are removable examples; a production screen must still work after both disappear. For UI-only projects, use the host renderer and skip route generation.
