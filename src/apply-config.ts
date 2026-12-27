import { readConfig, setIncludeGatewayInTotals } from './config.js'
import { setProjectLinks } from './git-origin.js'
import { setFlatRateModels, setFlatRateRemoved, setLocalModelSavings, setModelAliases, setPriceDiscounts, setPriceOverrides, setProxyPaths } from './models.js'

/// Hands the saved settings that change figures to the modules that work with them.
export async function applyConfig(): Promise<void> {
  const config = await readConfig()
  setModelAliases(config.modelAliases ?? {})
  setPriceOverrides(config.priceOverrides ?? {})
  setPriceDiscounts(config.discounts ?? {})
  setLocalModelSavings(config.localModelSavings ?? {})
  setFlatRateModels(config.flatRateModels ?? [])
  setFlatRateRemoved(config.flatRateModelsRemoved ?? [])
  setProxyPaths(config.proxyPaths ?? [])
  setProjectLinks(config.projectLinks)
  setIncludeGatewayInTotals(config.includeGatewayInTotals === true)
}
