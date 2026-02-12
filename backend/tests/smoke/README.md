# Smoke Tests

Integration tests that verify core backend functionality with real Redis and Wikipedia API calls.

## Running Tests

```bash
# Run all smoke tests
bun test tests/smoke

# Run specific test file
bun test tests/smoke/registration.test.ts

# Run with verbose output
bun test --verbose tests/smoke
```

## Test Coverage

### registration.test.ts
- ✅ User registration with UUID validation
- ✅ Category initialization with Wikipedia API
- ✅ Candidate pool creation
- ✅ Category score initialization
- ✅ Input validation (min 3 categories, valid UUID)

### posts.test.ts
- ✅ Batch post fetching
- ✅ No duplicate posts across multiple fetches
- ✅ Posts marked as seen
- ✅ Served posts removed from candidate pool
- ✅ Article structure validation

### engagement.test.ts
- ✅ Like recording with score boost
- ✅ Click recording with time spent
- ✅ Category score increases after engagement
- ✅ Ancestor map cache invalidation
- ✅ Error handling for invalid articles

## Prerequisites

- Redis running on localhost:6379
- Internet connection (for Wikipedia API)

## Notes

- Tests use unique UUIDs per test suite to avoid conflicts
- Cleanup happens in `beforeAll` hooks
- Tests have extended timeouts (15-30s) due to Wikipedia API calls
- Tests actually hit Wikipedia API (not mocked) to verify real integration
