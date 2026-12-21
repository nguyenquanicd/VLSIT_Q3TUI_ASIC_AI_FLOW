# Build a feature

Implement a new users list directly in `app/users/page.tsx`. Keep a one-screen filter there until another consumer needs it. Put request logic in `features/users/api/users.api.ts`, validation in `features/users/schemas/user.schema.ts` and independently interactive rows in `features/users/components/user-row.tsx`. Only create modules the implementation uses.

If another feature needs the same client, promote the shared contract to `<root>/api/` rather than importing the users route. Keep pure transforms in `utils/` and renderer-dependent hooks in `hooks/`. Do not add forwarding page components or empty directory trees.
