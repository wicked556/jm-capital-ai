// Read-only account selection helpers for MyFundedPerps routes.
// MFP_ACCOUNT_ID is an optional default; ?account_id= always takes precedence when present.
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function validAccountId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 160 && ACCOUNT_ID_PATTERN.test(id);
}

// Fail closed: an invalid configured value yields no default and an error flag.
export function configuredAccountId(envValue) {
  const value = String(envValue ?? '').trim();
  if (value === '') return { id: null, error: null };
  if (validAccountId(value)) return { id: value, error: null };
  return { id: null, error: 'MFP_ACCOUNT_ID is set but does not match the account_id format; no default account is used.' };
}

// Returns the account id to use, or null when neither a valid query value nor a valid default exists.
export function resolveAccountId(searchParams, defaultId = null) {
  const query = String(searchParams.get('account_id') || '').trim();
  if (query) return validAccountId(query) ? query : null;
  return validAccountId(defaultId) ? defaultId : null;
}

