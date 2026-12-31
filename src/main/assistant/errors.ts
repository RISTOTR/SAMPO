import { SampoError } from '../domain/errors'

export class LocalProviderUnavailableError extends SampoError {
  constructor(message = 'The local inference provider is unavailable', cause?: unknown) {
    super(message, 'LOCAL_PROVIDER_UNAVAILABLE', cause)
  }
}

export class AssistantModelNotVerifiedError extends SampoError {
  constructor(message: string) {
    super(message, 'ASSISTANT_MODEL_NOT_VERIFIED')
  }
}

export class LocalProviderError extends SampoError {
  constructor(message: string) {
    super(message, 'LOCAL_PROVIDER_ERROR')
  }
}

export class AssistantBusyError extends SampoError {
  constructor() {
    super('Another Ask Sampo question is still being answered.', 'ASSISTANT_BUSY')
  }
}
