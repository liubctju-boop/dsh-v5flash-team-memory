import { mount } from './memory.js'

export const name = 'v5flash-team-memory'
export const inject = ['tools', 'agents']

export function apply(ctx, config) {
  return mount(ctx, config)
}
