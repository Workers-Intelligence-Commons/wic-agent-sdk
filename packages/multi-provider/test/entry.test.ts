import { expect, test } from 'bun:test'

test('the entry point exports the adapter, its catalog and its providers', async () => {
  const module = (await import('@workers-intelligence-commons/multi-provider')) as object
  for (const name of [
    'multiProviderModel',
    'checkCredential',
    'listModels',
    'genericProvider',
    'PROVIDERS',
    'openai',
    'anthropic',
    'google',
    'xai',
    'mistral',
    'opencodeGo',
    'openrouter',
  ]) {
    expect(module).toHaveProperty(name)
  }
})
