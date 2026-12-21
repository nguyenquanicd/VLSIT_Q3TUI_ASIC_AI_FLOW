# State placement

Keep the draft value of one editor in React state. For a controlled editor the parent owns the value: call the change callback and respect a rejected change. Use Context to scope a theme, focus region or per-instance store. For shared mutable filters use `features/users/stores/users.store.ts`:

```ts
import { create } from 'zustand'

type Filters = { query: string; setQuery: (query: string) => void }
export const useFilters = create<Filters>((set) => ({
  query: '',
  setQuery: (query) => set({ query }),
}))
```

Read `useFilters(s => s.query)` in the results view. Avoid subscribing to the entire store or copying cached server responses into it. Scope stores to the screen when separate instances must not share edits.
