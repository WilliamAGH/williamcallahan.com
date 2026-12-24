# Log, Error, Debug, Network & Handling Architecture

**Functionality:** `log-error-debug-handling`

## Core Objective

To provide comprehensive logging, error handling, debugging, network resilience, and monitoring capabilities throughout the application. This includes structured logging, error boundaries, debug utilities, retry mechanisms, health monitoring endpoints, and integration with error tracking services like Sentry.

## Architecture Overview

The system provides multiple layers of observability and resilience:

1. **Logging** - Centralized, controllable logging with environment awareness
2. **Error Handling** - Type-safe error management with recovery mechanisms
3. **Debugging** - Conditional debug output and diagnostic endpoints
4. **Monitoring** - Health checks, error tracking, and performance monitoring
5. **Network Resilience** - Retry mechanisms with exponential backoff for transient failures

## Key Files and Responsibilities

### Logging Infrastructure

#### Core Logger

- **`lib/utils/logger.ts`**: Shared logging utility
  - Provides leveled output helpers for `debug`, `info`, `warn`, and `error`
  - Used by server utilities and API routes for consistent log formatting

#### Environment-Aware Logger

- **`lib/utils/env-logger.ts`**: Environment-aware logger
  - Supports category-scoped structured metadata
  - Controlled by environment/runtime context for verbosity

#### Debug Utilities

- **`lib/utils/debug.ts`**: Conditional debugging functions
  - `debug()`, `debugWarn()`, `debugError()` functions
  - Only logs when `NODE_ENV` is 'development' or `--debug` flag present
  - Helps reduce noise in production logs

### Error Handling

#### Typed Error Contracts

- **`types/error.ts`**: Application error categorization and error-boundary contracts
  - Owns shared error shapes and categorization types
- **`lib/utils/error-utils.ts`**: Runtime error helpers
  - Owns `getErrorMessage()`, `getProperty()`, retry categorization, and normalization

#### React Error Boundaries

- **`components/ui/error-boundary.client.tsx`**: Generic error boundary
  - Catches React component errors
  - Provides fallback UI
  - Logs errors to tracking service

#### Page-Level Error Handling

- **`app/error.tsx`**: App Router error page
- **`app/global-error.tsx`**: Global error boundary
- **`app/not-found.tsx`**: 404 error page
- **`app/bookmarks/error.tsx`**: Bookmarks section error UI

### Debug & Monitoring Endpoints

#### API Routes

1. **`/api/debug/posts`**
   - Provides detailed debugging info about blog posts
   - Secured with `DEBUG_API_SECRET` Bearer token
   - Returns 403 Forbidden in production
   - Fixed async operations using `Promise.all`
   - **Issues**: Uses console instead of structured logging
   - **Runtime Guarantee**: Uses `request.headers` directly (no `next/headers()` dependency) so bearer
     tokens are evaluated at request time even with `cacheComponents` enabled.

2. **`/api/health`**
   - Basic health check endpoint (public)
   - Returns only a lightweight status/timestamp payload for load balancers and uptime monitors
   - A passing health check does not prove search or chat work. The scheduler's live feature check
     (`scheduler/lib/feature-check.ts`) asks the public site one search and one chat question every
     30 minutes and logs `[FeatureCheck] <feature> passed`; Grafana alerts when a feature has no
     pass for 75 minutes, which also covers a scheduler that stopped running.
   - Metrics companion route (`/api/health/metrics`) requires a bearer token and reads directly from
     `request.headers`; no public status page exposes raw system telemetry.
   - Metrics failures now return `503` with `status: "degraded"` instead of masking probe errors as healthy.

3. **`/api/ip`**
   - Returns client's real IP address (public)
   - Extracts from Cloudflare/proxy headers
   - **Notes**: Protected by proxy-layer sitewide rate limiting to mitigate crawler/bot bursts (see `lib/middleware/sitewide-rate-limit.ts`).

4. **`/api/log-client-error`**
   - Receives and logs client-side errors
   - Provides server-side logging for browser errors

5. **`/api/tunnel`**
   - Proxies Sentry events to avoid CORS
   - **Notes**: Protected by proxy-layer sitewide rate limiting; request size limits still need a dedicated guard.

6. **`/sentry-example-page`**
   - Client-side page for testing Sentry integration
   - Tests SDK connectivity and error tracking

#### Debugging Scripts

- **`scripts/bookmark-diagnostics.ts`**: Bookmark diagnostics utility
  - Captures runtime bookmark pipeline diagnostics
  - Supports targeted investigations for refresh/cache behavior

### Middleware Protection

- Blocks `/api/debug/*` routes in production (`src/proxy.ts`)
- Returns 404 for debug endpoints in production environment

### Instrumentation

- **`instrumentation.ts`**: Server-side instrumentation setup
- **`instrumentation-client.ts`**: Client-side instrumentation setup. The session recorder
  (`@sentry/replay`) is a separate download that starts after the page's `load` event, so it never
  delays a page; keep its version equal to `@sentry/nextjs`.

### Network Resilience

#### Retry Utilities

- **`lib/utils/retry.ts`**: Generic retry operation functionality
  - Provides `retryOperation` function for async operations
  - Implements exponential backoff strategy
  - Crucial for handling transient network errors
  - Improves application resilience for API calls
  - ** ISSUES**:
    - Returns null on failure, losing error context
    - Should throw errors to preserve failure information

## Error Flow Hierarchy

1. **Type Guards** (earliest detection)
   - Validate data at boundaries
   - Prevent errors from propagating

2. **Try-Catch Blocks** (function level)
   - Handle expected errors
   - Transform errors for upper layers

3. **Error Boundaries** (component level)
   - Catch React rendering errors
   - Provide fallback UI

4. **Route Error Pages** (page level)
   - Handle navigation errors
   - Server-side errors

5. **Global Error Handler** (application level)
   - Last resort error handling
   - Critical error recovery

## State & Data Flow

- **Normal Operation**: Component calls `logger.warn("Warning")` -> Logger checks `isSilent` is false -> Calls `console.warn`
- **Test Operation**: Setup calls `logger.setSilent(true)` -> Logger checks fail -> No console output
- **Error Flow**: Error thrown -> Caught by boundary -> Logged to Sentry -> User sees fallback UI
- **Health Probe Flow**: system metrics probe succeeds -> `/api/health/metrics` returns `200 healthy`; probe throws ->
  `/api/health/metrics` returns `503 degraded`
- **Debug Flow**: Debug mode check -> Conditional output -> Development-only logging
- **Network Retry Flow**: API call fails -> Retry with exponential backoff -> Success or final failure -> Return result or null

## Security Considerations

### CRITICAL Priority Issues

1. **Server/Client Boundary Regressions**
   - Search and bookmark modules are now separated by dedicated API routes and searcher modules.
   - **Guardrail**: Keep client modules from importing server-only search/data-access code.

2. **Unstructured Error Logging**
   - Widespread use of `console.log/error` instead of centralized logger
   - **Fix**: Replace all console statements with structured logger

### MEDIUM Priority Issues

1. **Ambiguous Error Handling**
   - `lib/utils/retry.ts` returns null on failure, losing error context
   - **Fix**: Throw errors to distinguish from legitimate false results

2. **Information Disclosure**
   - `app/api/github-activity/refresh/route.ts` leaks env var names
   - Health endpoint exposes system details
   - **Fix**: Sanitize error messages in production

3. **Rate Limiting**
   - Proxy-layer sitewide rate limiting is enforced for incoming requests (health endpoints are exempt).
   - **Next**: Add dedicated per-endpoint limits only where needed (e.g., request size limits for `/api/tunnel`).

### LOW Priority Issues

1. **Stack Trace Information**
   - Full stack traces visible in development
   - **Fix**: Ensure production builds strip traces

2. **Missing Error Boundaries**
   - Some high-risk components lack error boundary protection
   - **Fix**: Add error boundaries to data fetching components

## Best Practices

### Error Creation

- Use specific error types for different domains
- Include relevant context in error objects
- Maintain error message consistency

### Error Handling

```typescript
try {
  const data = await fetchAPI();
} catch (error) {
  throw new BlogPostDataError("API request failed", slug, error);
}
```

### Component Error Boundaries

```typescript
<ErrorBoundary fallback={<ErrorFallback />}>
  <RiskyComponent />
</ErrorBoundary>
```

### Structured Logging

```typescript
logger.error("Operation failed", {
  error,
  context: { userId, operation },
});
```

### Network Retry

```typescript
const result = await retryOperation(async () => await fetchAPI(url), {
  maxRetries: 3,
  delay: 1000,
});
if (!result) {
  // Handle final failure
}
```

## Integration Points

- **Sentry Integration**: Automatic error reporting with context
- **Monitoring**: Errors trigger alerts and metrics
- **User Experience**: Error UI components provide feedback
- **Development**: Enhanced error messages in dev mode
- **Testing**: Silent mode for test environments
- **Network Operations**: Retry logic for all external API calls
- **Mock Testing**: Node-fetch mock for network testing

## Improvements Needed

### Immediate Actions Required

1. **Implement Rate Limiting**: Add rate limiting to all endpoints
2. **Reduce Health Info**: Limit health endpoint to status only
3. **Structured Logging**: Replace console.\* with logger.ts
4. **Request Size Limits**: Add body size limits to tunnel endpoint

### Medium-term Improvements

1. **Centralized Authentication**: Middleware-based auth for debug endpoints
2. **Error Recovery**: Implement automatic retry for transient errors
3. **Circuit Breaker**: Add pattern for failing services

### Long-term Enhancements

1. **Error Analytics**: Track patterns and frequencies
2. **Performance Monitoring**: Add metrics collection
3. **Distributed Tracing**: Implement request correlation
4. **Error Budgets**: Set up SLOs and monitoring

## Testing Considerations

- Error boundary tests
- Error recovery mechanisms
- Message sanitization verification
- Server/client separation tests
- Mock implementations for test environments
- Network retry logic tests
- Exponential backoff verification

## Notes

- The global `isSilent` flag in logging is simple but effective for this project's scale
- In larger applications, consider dependency injection or context-based systems
- The logging system captures both client-side and server-side events
- Debug endpoints are development tools and must be properly secured in production
