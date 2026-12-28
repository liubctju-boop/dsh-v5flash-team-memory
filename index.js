import { mount } from './memory.js'
import { registerRecall, workflowOptions } from './recall.js'

export const name = 'v5flash-team-memory'
export const inject = ['tools', 'agents']

export function apply(ctx, config) {
  const settings = workflowOptions(config, undefined, ctx.get('profileContext')?.name)
  const binding = mount(ctx, settings)
  registerRecall(ctx, binding, settings)
}
