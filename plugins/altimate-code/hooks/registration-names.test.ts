import { expect, test } from 'claude-code/testing'

import { HEALTH_COMMAND as HEALTH_IN_MESSAGES } from './features/health-pure'
import { TO_MODEL_COMMAND as TO_MODEL_IN_MESSAGES } from './features/to-model-pure'
import { HEALTH_COMMAND, TO_MODEL_COMMAND } from './integrations'

test('the commands the messages name are the commands the hooks module registers', () => {
  expect(HEALTH_IN_MESSAGES).toBe(HEALTH_COMMAND)
  expect(TO_MODEL_IN_MESSAGES).toBe(TO_MODEL_COMMAND)
})
