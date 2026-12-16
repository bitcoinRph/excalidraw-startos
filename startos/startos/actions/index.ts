import { sdk } from '../sdk'
import { configureAi } from './configureAi'
import { connectAgent } from './connectAgent'
import { rotateApiToken } from './rotateApiToken'
import { showApiToken } from './showApiToken'

export const actions = sdk.Actions.of()
  .addAction(showApiToken)
  .addAction(connectAgent)
  .addAction(configureAi)
  .addAction(rotateApiToken)
