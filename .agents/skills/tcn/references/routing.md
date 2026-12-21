# Application routing

For `users/[id]/page.tsx`, first scaffold the route and generate types. Then use:

```tsx
import Link from 'tcn-router/link'

export default function User({ params, searchParams }: PageProps<'/users/[id]'>) {
  return (
    <box>
      <text>{params.id}: {searchParams.get('tab') ?? 'profile'}</text>
      <Link id="home" href="/">Home</Link>
    </box>
  )
}
```

Ensure `/` exists. Encode dynamic values as individual URL segments. Use `[...slug]` for a nonempty array and `[[...slug]]` when the parent URL is valid too. Keep private helpers in `_private`; `(group)` organizes without adding a URL part. Use `notFound()` for absent data, `redirect()` for render-time replacement and `push()` in event handlers. A `loading.tsx` boundary only catches suspension, not pending effects.

When routing is enabled, add a default-exported screen at `<root>/<router.appDir>/users/[id]/page.tsx`. Run `tcn typegen` for `PageProps<'/users/[id]'>`. Import `Link` from `tcn-router/link` and `useRouter` from `tcn-router/navigation`. Layouts persist; templates remount. Keep generated files out of source control.

Put shared application components directly in `components/`. Use feature-local hooks, components, lib, stores, schemas, types, utils and api as needed. Prefer local React state, Context for scoped values and narrow Zustand selectors for shared reactive state. Run `tcn dev` during development and `tcn build` before `tcn start`.
