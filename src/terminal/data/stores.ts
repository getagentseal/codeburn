/// One store for all tools and one for each tool that was chosen, so what was read about one stays while another is shown.

import { toolsOf } from './data.js'
import type { Store } from './store.js'

export class ToolStores {
  private readonly stores = new Map<string, Store>()
  /// The one on screen.
  current: Store

  constructor(private readonly create: (provider: string) => Store, provider: string) { this.current = this.of(provider) }

  private of(provider: string): Store {
    const store = this.stores.get(provider) ?? this.create(provider)
    this.stores.set(provider, store)
    return store
  }

  show(provider: string): void {
    const { data } = this.current, { plans, computer, money, firstDay } = data
    this.current = this.of(provider)
    // The plans and this computer are the same for every tool.
    this.current.set({ plans, computer, ...(this.current.data.periods.today ? {} : { money, firstDay }), tools: data.scope.provider === 'all' ? toolsOf(data) : data.tools })
  }

  forget(key?: string): void { for (const store of this.stores.values()) store.forget(key) }
}
