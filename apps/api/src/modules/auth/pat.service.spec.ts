import { scopeSatisfies } from './pat.service.js';

describe('scopeSatisfies', () => {
  it('api:write includes api:read, not the other way round', () => {
    expect(scopeSatisfies(['api:read'], 'api:read')).toBe(true);
    expect(scopeSatisfies(['api:write'], 'api:read')).toBe(true);
    expect(scopeSatisfies(['api:write'], 'api:write')).toBe(true);
    expect(scopeSatisfies(['api:read'], 'api:write')).toBe(false);
  });

  it('repository:write includes repository:read; the families never mix', () => {
    expect(scopeSatisfies(['repository:write'], 'repository:read')).toBe(true);
    expect(scopeSatisfies(['repository:read'], 'repository:write')).toBe(false);
    expect(scopeSatisfies(['api:write'], 'repository:read')).toBe(false);
    expect(scopeSatisfies(['repository:write'], 'api:read')).toBe(false);
    expect(scopeSatisfies(['repository:write'], 'api:write')).toBe(false);
    expect(scopeSatisfies([], 'api:read')).toBe(false);
  });

  it('repository:status allows nothing but itself (ADR-087 §11)', () => {
    expect(scopeSatisfies(['repository:status'], 'repository:status')).toBe(true);
    for (const other of ['api:read', 'api:write', 'repository:read', 'repository:write'] as const) {
      expect(scopeSatisfies(['repository:status'], other)).toBe(false);
    }
    expect(scopeSatisfies(['repository:write', 'api:write'], 'repository:status')).toBe(false);
  });
});
