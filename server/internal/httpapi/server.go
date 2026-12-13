// Package httpapi exposes the REST API: decode, authenticate, call a
// service, map errors, encode. Domain logic stays in the services.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"strings"
	gosync "sync"
	"time"

	"github.com/go-chi/chi/v5"

	"pontis/internal/activity"
	"pontis/internal/auth"
	"pontis/internal/backup"
	"pontis/internal/canonical"
	"pontis/internal/changeset"
	"pontis/internal/device"
	"pontis/internal/distribution"
	"pontis/internal/jobs"
	"pontis/internal/library"
	"pontis/internal/organizer"
	"pontis/internal/plaza"
	"pontis/internal/reconcile"
	"pontis/internal/schedule"
	"pontis/internal/space"
	"pontis/internal/spacetransfer"
	"pontis/internal/startpage"
	"pontis/internal/store/sqlite"
	"pontis/internal/sync"
	"pontis/internal/token"
	"pontis/internal/transfer"
)

// ProductVersion is the server product version reported by /meta.
const ProductVersion = "0.2.0"

// APIVersion is the HTTP API version.
const APIVersion = "v1"

// SessionCookie is the web session cookie name.
const SessionCookie = "pontis_session"

// Server wires the HTTP API onto the domain services.
type Server struct {
	Auth          *auth.Service
	Activity      *activity.Service
	Devices       *device.Service
	Spaces        *space.Service
	Sync          *sync.Service
	Reconcile     *reconcile.Service
	Library       *library.Service
	Changesets    *changeset.Service
	Tokens        *token.Service
	Backups       *backup.Service
	Organizer     *organizer.Service
	Plaza         *plaza.Service
	Jobs          *jobs.Service
	Schedules     *schedule.Service
	Transfer      *transfer.Service
	SpaceTransfer *spacetransfer.Service
	StartPage     *startpage.Service
	Accounts      *sqlite.AccountStore

	// OIDC is the single sign-on relying party. Nil on an instance without
	// a configured provider: the /auth/oidc/* endpoints then redirect the
	// browser back with OIDC_UNAVAILABLE and password login stays open.
	OIDC *auth.OIDCService

	// Web serves the compiled Web app for any path the API routes do not
	// claim. Nil in a checkout that never staged a build; the server then
	// answers with a hint instead of an empty page.
	Web fs.FS

	// Distribution is the extension package this binary carries, validated at
	// boot. A checkout that never ran a release build holds nothing, and the
	// download endpoints say so rather than failing.
	Distribution *distribution.Source

	// Deploy is the deployment mode: external origin, TLS behind a proxy, and
	// which peers may report it. It gates the session cookie's Secure
	// attribute and the origin check on cookie-authenticated writes.
	Deploy Deployment

	// InstanceID identifies this server installation across URL changes.
	InstanceID string

	// AuthRateLimit caps bursts on public auth & pairing endpoints (R21).
	// Nil lazily initializes the default in-memory token bucket limiter.
	AuthRateLimit *RateLimiter
	rateLimitOnce gosync.Once

	Logger *slog.Logger
}

// context keys for request principals.
type ctxKey int

const (
	ctxUser ctxKey = iota
	ctxSessionToken
	ctxSessionID
	ctxDevice
	ctxAPIToken
)

// currentUser returns the authenticated user, if any.
func currentUser(r *http.Request) (auth.User, bool) {
	u, ok := r.Context().Value(ctxUser).(auth.User)
	return u, ok
}

// currentAPIToken returns the API token principal, if the request was
// authenticated by one. A session request has none.
func currentAPIToken(r *http.Request) (token.Principal, bool) {
	p, ok := r.Context().Value(ctxAPIToken).(token.Principal)
	return p, ok
}

// currentDevice returns the authenticated device, if any.
func currentDevice(r *http.Request) (device.Device, bool) {
	d, ok := r.Context().Value(ctxDevice).(device.Device)
	return d, ok
}

// Router builds the chi router with all routes.
func (s *Server) Router() http.Handler {
	r := chi.NewRouter()
	r.Use(securityHeadersMiddleware)
	r.Use(bodyLimitMiddleware)

	r.Get("/api/v1/meta", s.handleMeta)

	// Auth (public browser forms — same-origin enforced to block login/setup CSRF).
	r.Group(func(r chi.Router) {
		r.Use(s.requirePublicOrigin(false))
		r.Post("/api/v1/auth/setup", s.handleSetup)
		r.With(s.rateLimitPublicAuth).Post("/api/v1/auth/reset", s.handleResetPassword)
		r.With(s.rateLimitPublicAuth).Post("/api/v1/auth/register", s.handleRegister)
	})

	// Auth/pairing endpoints also called by the browser extension with
	// Origin: chrome-extension://... or moz-extension://...
	r.Group(func(r chi.Router) {
		r.Use(s.requirePublicOrigin(true), s.rateLimitPublicAuth)
		r.Post("/api/v1/auth/login", s.handleLogin)
		// Pairing redemption is public like the login it stands in for: the
		// redeemer holds no credential yet, just a code shown on a screen.
		r.Post("/api/v1/devices/pair", s.handlePairWithCode)
	})

	// OIDC single sign-on. Browser navigations, not API calls: start
	// redirects to the provider, callback returns with the code and leaves
	// with a session cookie. Public like the login they sit next to.
	r.Get("/api/v1/auth/oidc/start", s.handleOIDCStart)
	r.Get("/api/v1/auth/oidc/callback", s.handleOIDCCallback)

	// Public surface for a visitor with no session yet: the login page reads
	// /system/status to decide between the init and register entry points.
	r.Get("/api/v1/system/status", s.handleSystemStatus)
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Post("/api/v1/auth/logout", s.handleLogout)
		r.Get("/api/v1/auth/me", s.handleMe)
		r.Patch("/api/v1/auth/me", s.handleUpdateProfile)
		r.Post("/api/v1/auth/password", s.handleChangePassword)
	})

	// User task view + plan schedules (web session, owner-scoped).
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Get("/api/v1/tasks", s.handleListMyTasks)
		r.Post("/api/v1/jobs/{jobID}/cancel", s.handleCancelMyJob)
		r.Get("/api/v1/schedules", s.handleListSchedules)
		r.Post("/api/v1/schedules", s.handleCreateSchedule)
		r.Patch("/api/v1/schedules/{scheduleID}", s.handleUpdateSchedule)
		r.Delete("/api/v1/schedules/{scheduleID}", s.handleDeleteSchedule)
		r.Post("/api/v1/schedules/{scheduleID}/run-now", s.handleRunScheduleNow)
	})

	// Admin routes: enforced centrally by middleware so a new admin handler
	// can never omit the role check (R23).
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession, s.requireAdminMiddleware)
		r.Get("/api/v1/admin/users", s.handleListAdminUsers)
		r.Post("/api/v1/admin/users", s.handleCreateAdminUser)
		r.Patch("/api/v1/admin/users/{userID}", s.handleUpdateAdminUser)
		r.Post("/api/v1/admin/users/{userID}/reset-link", s.handleCreateResetLink)
		r.Patch("/api/v1/settings", s.handleUpdateSettings)
		r.Get("/api/v1/admin/jobs", s.handleListJobs)
		r.Post("/api/v1/admin/jobs", s.handleEnqueueJob)
		r.Post("/api/v1/admin/jobs/{jobID}/cancel", s.handleCancelJob)
		r.Post("/api/v1/admin/jobs/{jobID}/retry", s.handleRetryJob)
	})

	// Account management (web session).
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Get("/api/v1/devices/overview", s.handleDeviceOverview)
		// Revoke stops a device and keeps its record; delete removes the record
		// and refuses a device nobody has revoked yet. One endpoint used to do
		// both, so a revoked device vanished and the owner could never see or
		// finish the decision.
		r.Post("/api/v1/devices/{deviceID}/revoke", s.handleRevokeDevice)
		r.Delete("/api/v1/devices/{deviceID}", s.handleDeleteDevice)
		r.Get("/api/v1/settings", s.handleGetSettings)
		r.Get("/api/v1/tokens", s.handleListTokens)
		r.Post("/api/v1/tokens", s.handleCreateToken)
		r.Delete("/api/v1/tokens/{tokenID}", s.handleRevokeToken)
	})

	// Extension packages this binary carries. They sit next to the device
	// routes because that is where a person goes to install one, and behind the
	// same session check as the page that links to them. The whole /downloads
	// namespace is claimed, not just the versions that exist: a path under it
	// that falls through to the Web app would hand a browser an HTML page where
	// it expected a package, which is a broken download nobody can read.
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Get("/api/v1/distribution/extensions", s.handleDistributionExtensions)
		r.Get("/downloads/*", s.handleExtensionDownload)
		r.Head("/downloads/*", s.handleExtensionDownload)
	})

	// Spaces (web session).
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Get("/api/v1/spaces", s.handleListSpaces)
		r.Post("/api/v1/spaces", s.handleCreateSpace)
		r.Patch("/api/v1/spaces/{spaceID}", s.handleRenameSpace)
		r.Delete("/api/v1/spaces/{spaceID}", s.handleDeleteSpace)
	})

	// Canonical tree access (owner-scoped). The four groups below are the
	// API token surface: a web session carries its user's authority, a token
	// only the capability named here (doc 09 §9-10).
	r.Group(func(r chi.Router) {
		r.Use(s.requireScope(token.ScopeBookmarksRead), s.requireSpaceAccess)
		r.Get("/api/v1/spaces/{spaceID}/nodes", s.handleListNodes)
		r.Get("/api/v1/spaces/{spaceID}/root-slots", s.handleListRootSlots)
	})
	r.Group(func(r chi.Router) {
		r.Use(s.requireScope(token.ScopeBookmarksWrite), s.requireSpaceAccess)
		r.Post("/api/v1/spaces/{spaceID}/nodes", s.handleCreateNode)
		r.Patch("/api/v1/spaces/{spaceID}/nodes/{nodeID}", s.handleUpdateNode)
		r.Patch("/api/v1/spaces/{spaceID}/nodes/{nodeID}/move", s.handleMoveNode)
		r.Delete("/api/v1/spaces/{spaceID}/nodes/{nodeID}", s.handleDeleteNode)
	})
	r.Group(func(r chi.Router) {
		r.Use(s.requireScope(token.ScopeBackupsRead), s.requireSpaceAccess)
		r.Get("/api/v1/spaces/{spaceID}/backups", s.handleListBackups)
	})
	r.Group(func(r chi.Router) {
		r.Use(s.requireScope(token.ScopeBackupsWrite), s.requireSpaceAccess)
		r.Post("/api/v1/spaces/{spaceID}/backups", s.handleCreateBackup)
		r.Post("/api/v1/spaces/{spaceID}/backups/{backupID}/restore", s.handleRestoreBackup)
		r.Patch("/api/v1/spaces/{spaceID}/backups/{backupID}", s.handleUpdateBackup)
		r.Delete("/api/v1/spaces/{spaceID}/backups/{backupID}", s.handleDeleteBackup)
	})

	// Session-only tree work: no API token capability covers activity,
	// undo, organizer, transfer or import/export yet, so a token bearing
	// bookmarks:write still cannot reach them.
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession, s.requireSpaceAccess)
		r.Get("/api/v1/spaces/{spaceID}/activity", s.handleSpaceActivity)
		r.Post("/api/v1/spaces/{spaceID}/changesets/{changeSetID}/undo", s.handleUndoChangeSet)
		r.Post("/api/v1/spaces/{spaceID}/organizer/link-check", s.handleRunLinkCheck)
		r.Get("/api/v1/spaces/{spaceID}/organizer/link-check/results", s.handleLinkCheckResults)
		r.Post("/api/v1/spaces/{spaceID}/organizer/link-check/delete", s.handleDeleteBrokenLinks)
		r.Get("/api/v1/spaces/{spaceID}/organizer/duplicates", s.handleDuplicates)
		r.Post("/api/v1/spaces/{spaceID}/transfers", s.handleSpaceTransfer)
		r.Post("/api/v1/spaces/{spaceID}/export", s.handleExport)
		r.Post("/api/v1/spaces/{spaceID}/import/preview", s.handleImportPreview)
		r.Post("/api/v1/spaces/{spaceID}/import/apply", s.handleImportApply)
	})

	// Plaza / publications (web session).
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Get("/api/v1/plaza/publications", s.handleListPlaza)
		r.Get("/api/v1/plaza/facets", s.handlePlazaFacets)
		r.Post("/api/v1/publications", s.handlePublish)
		r.Get("/api/v1/publications/{publicationID}", s.handleGetPublication)
		r.Get("/api/v1/publications/{publicationID}/versions", s.handleListPublicationVersions)
		r.Patch("/api/v1/publications/{publicationID}", s.handleUpdatePublication)
		r.Delete("/api/v1/publications/{publicationID}", s.handleUnpublish)
		r.Post("/api/v1/publications/{publicationID}/apply", s.handleApplyPublication)
		r.Post("/api/v1/publications/{publicationID}/apply/preview", s.handlePreviewApplyPublication)
	})

	// Device registration (web session): returns the one-time device secret.
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Post("/api/v1/devices", s.handleRegisterDevice)
		// A pairing code is how the extension gets that secret without the
		// user typing a password into it (and the only way for an
		// SSO-provisioned account, which has no password).
		r.Post("/api/v1/devices/pairing-codes", s.handleCreatePairingCode)
	})

	// Browsing statistics the extension uploads (core/activity). Ingest is
	// device-credential territory and writes only the uploader's own rows;
	// the reads are web-session territory and scoped to the session's user.
	// There is no admin path to these numbers, on purpose.
	r.Group(func(r chi.Router) {
		r.Use(s.requireSession)
		r.Get("/api/v1/activity/overview", s.handleActivityOverview)
		r.Get("/api/v1/activity/hosts", s.handleActivityHosts)
	})

	// Device-scoped API (device credential).
	r.Group(func(r chi.Router) {
		r.Use(s.requireDevice)
		r.Get("/api/v1/device/spaces", s.handleDeviceSpaces)
		r.Get("/api/v1/device/bindings", s.handleListBindings)
		r.Post("/api/v1/device/bindings", s.handleCreateBinding)
		// Replace-per-day browse-statistics batches (core/activity). The
		// device identity decides whose rows are written; the body carries
		// no user reference at all.
		r.Post("/api/v1/device/activity/batches", s.handleDeviceActivityIngest)
		// Unbind: the device drops its subscription; the space keeps its data.
		r.Delete("/api/v1/device/bindings/{bindingID}", s.handleDeleteBinding)
		// Unpair: the device revokes itself, which is what the settings page's
		// 解除配对 dialog promises and what used to leave the account side bound.
		r.Post("/api/v1/device/revoke", s.handleDeviceRevokeSelf)
		r.Post("/api/v1/sync/bindings/{bindingID}", s.handleSync)
		r.Get("/api/v1/sync/bindings/{bindingID}/snapshot", s.handleSnapshot)
		r.Post("/api/v1/sync/transfers", s.handleDeviceTransfer)

		// Start page read: one folder's subtree, inside a space this device
		// already syncs. Entitlement comes from the binding, so no second
		// approval and no account re-authentication is involved (§11.2).
		r.Get("/api/v1/device/start-page/snapshot", s.handleDeviceStartPageSnapshot)

		// The release this instance can upgrade the extension to. Same body as
		// the web-facing catalog, mounted here because a device credential is
		// not a session: without this route the extension could never reach the
		// list doc §10.3 asks it to read. It is a read of public package
		// metadata, not a device-scoped resource, so it filters nothing.
		r.Get("/api/v1/device/extensions", s.handleDistributionExtensions)

		// Reconciliation lifecycle (doc 08 §9-§14): the only way a
		// pending_initial binding becomes active.
		r.Post("/api/v1/sync/bindings/{bindingID}/reconciliations", s.handleCreateReconciliation)
		r.Get("/api/v1/sync/bindings/{bindingID}/reconciliation", s.handleActiveReconciliation)
		r.Post("/api/v1/sync/bindings/{bindingID}/client-snapshots", s.handleSubmitClientSnapshot)
		r.Post("/api/v1/sync/bindings/{bindingID}/server-snapshots", s.handleCreateServerSnapshot)
		r.Get("/api/v1/sync/server-snapshots/{snapshotID}", s.handleGetServerSnapshot)
		r.Get("/api/v1/sync/server-snapshots/{snapshotID}/nodes", s.handleListServerSnapshotNodes)
		r.Get("/api/v1/sync/reconciliations/{sessionID}", s.handleGetReconciliation)
		r.Post("/api/v1/sync/reconciliations/{sessionID}/plan", s.handlePlanReconciliation)
		r.Put("/api/v1/sync/reconciliations/{sessionID}/decisions", s.handleDecideReconciliation)
		r.Post("/api/v1/sync/reconciliations/{sessionID}/commit", s.handleCommitReconciliation)
		r.Get("/api/v1/sync/reconciliations/{sessionID}/steps", s.handleReconciliationSteps)
		r.Post("/api/v1/sync/reconciliations/{sessionID}/complete", s.handleCompleteReconciliation)
	})

	// Nothing matched. An unknown API route stays an API error; a path the
	// Web app routes on the client falls through to the embedded dist.
	r.NotFound(s.handleNotFound)
	r.MethodNotAllowed(s.handleMethodNotAllowed)

	return r
}

// --- error envelope ---

type errorEnvelope struct {
	Error errorBody `json:"error"`
}

type errorBody struct {
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	RequestID string         `json:"request_id"`
	Details   map[string]any `json:"details,omitempty"`
}

func (s *Server) writeError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	s.writeErrorWithDetails(w, r, status, code, message, nil)
}

// writeErrorWithDetails emits the unified error envelope with optional
// structured details (e.g. undo review reasons).
func (s *Server) writeErrorWithDetails(w http.ResponseWriter, r *http.Request, status int, code, message string, details map[string]any) {
	// A 5xx the operator cannot see is a 5xx nobody can diagnose: the client
	// only ever gets the generic "internal error", so this is the record.
	if status >= http.StatusInternalServerError && s.Logger != nil {
		s.Logger.Error("request failed",
			"code", code, "method", r.Method, "path", r.URL.Path, "status", status)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(errorEnvelope{Error: errorBody{
		Code:      code,
		Message:   message,
		RequestID: requestID(r),
		Details:   details,
	}})
}

func requestID(r *http.Request) string {
	if id := r.Header.Get("X-Request-Id"); id != "" {
		return id
	}
	return "req_unknown"
}

// --- shared helpers ---

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	ct := r.Header.Get("Content-Type")
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil || mediaType != "application/json" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnsupportedMediaType)
		_ = json.NewEncoder(w).Encode(errorEnvelope{Error: errorBody{
			Code:      "UNSUPPORTED_MEDIA_TYPE",
			Message:   "Content-Type must be application/json",
			RequestID: requestID(r),
		}})
		return false
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_ = json.NewEncoder(w).Encode(errorEnvelope{Error: errorBody{
				Code:      "PAYLOAD_TOO_LARGE",
				Message:   "request body exceeds limit",
				RequestID: requestID(r),
			}})
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(errorEnvelope{Error: errorBody{
			Code:      "INVALID_JSON",
			Message:   err.Error(),
			RequestID: requestID(r),
		}})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// --- handlers: meta ---

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"instance_id":            s.InstanceID,
		"product_version":        ProductVersion,
		"api_version":            APIVersion,
		"sync_protocol_versions": []int{sync.ProtocolVersion},
	})
}

// --- handlers: auth ---

type setupRequest struct {
	Username    string `json:"username"`
	Password    string `json:"password"`
	DisplayName string `json:"display_name"`
	Email       string `json:"email"`
}

func (s *Server) handleSetup(w http.ResponseWriter, r *http.Request) {
	needs, err := s.Auth.NeedsSetup(r.Context())
	if err != nil {
		s.writeError(w, r, http.StatusInternalServerError, "INTERNAL", err.Error())
		return
	}
	if !needs {
		s.writeError(w, r, http.StatusConflict, "ALREADY_INITIALIZED", "instance already has an admin")
		return
	}

	var req setupRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	user, err := s.Auth.SetupAdmin(r.Context(), auth.CreateUserParams{
		Username:    req.Username,
		Password:    req.Password,
		DisplayName: req.DisplayName,
		Email:       req.Email,
	})
	if err != nil {
		s.mapAuthError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, fromUser(user))
}

// defaultSpaceName is what a freshly registered account opens with. Doc 09 §4
// promises one ordinary Space per new account so the first screen is a
// workspace and not an empty list; the name is fixed rather than localized
// because it becomes part of a file name (space.ValidateName).
const defaultSpaceName = "Personal"

// handleRegister is the public registration path. It is deliberately narrower
// than /auth/setup: it only ever creates a role=user account on an instance
// that already has an admin, and only while the operator keeps
// registration_mode on `open`.
func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	// Local signups on a pure-SSO instance would create accounts that can
	// never log in with them; auto-provisioning through the provider is the
	// way in instead.
	if s.passwordLoginBlocked(w, r) {
		return
	}
	settings, err := s.currentSettings(r.Context())
	if err != nil {
		s.writeError(w, r, http.StatusInternalServerError, "INTERNAL", "internal error")
		return
	}
	needs, err := s.Auth.NeedsSetup(r.Context())
	if err != nil {
		s.writeError(w, r, http.StatusInternalServerError, "INTERNAL", err.Error())
		return
	}
	if needs {
		// auth.Service hands the admin role to the first account it creates,
		// so registration on an uninitialized instance would be an
		// unauthenticated path to that role. Bootstrap is /auth/setup only.
		s.writeError(w, r, http.StatusConflict, "NOT_INITIALIZED", "instance has no admin account yet")
		return
	}
	if settings["registration_mode"] != registrationOpen {
		s.writeError(w, r, http.StatusForbidden, "REGISTRATION_CLOSED", "this instance does not accept new accounts")
		return
	}

	// The same four fields setup takes; the decoder rejects anything else.
	var req setupRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	user, err := s.Auth.CreateMemberUser(r.Context(), auth.CreateUserParams{
		Username:      req.Username,
		Password:      req.Password,
		DisplayName:   req.DisplayName,
		Email:         req.Email,
		EmailVerified: false,
	})
	if err != nil {
		s.mapAuthError(w, r, err)
		return
	}

	if err := s.provisionDefaultSpace(r.Context(), user.ID); err != nil {
		// The account exists and can sign in. Reporting a failure here would
		// tell the client to retry, and the retry dies on USERNAME_TAKEN — so
		// log the degraded first run and answer 201.
		s.Logger.Warn("register: default space provisioning failed",
			"user_id", user.ID, "error", err)
	}
	writeJSON(w, http.StatusCreated, fromUser(user))
}

// provisionDefaultSpace gives a new account the Space doc 09 §4 promises and
// records it as the account's default.
func (s *Server) provisionDefaultSpace(ctx context.Context, userID string) error {
	sp, err := s.Spaces.Create(ctx, canonical.UserID(userID), defaultSpaceName)
	if err != nil {
		return err
	}
	return s.Accounts.SetDefaultSpaceID(ctx, userID, string(sp.ID), time.Now().UTC())
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if s.passwordLoginBlocked(w, r) {
		return
	}
	var req loginRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Username != "" {
		if ok, retryAfter := s.authLimiter().AllowIPAccount(s.clientIP(r), req.Username); !ok {
			w.Header().Set("Retry-After", fmt.Sprintf("%d", int(math.Ceil(retryAfter.Seconds()))))
			s.writeError(w, r, http.StatusTooManyRequests, "RATE_LIMITED", "too many login attempts for this account")
			return
		}
	}

	// Session token also serves extension pairing (doc 08 §3); clients
	// without cookies use the body token as a Bearer credential.
	token, sess, user, err := s.Auth.Login(r.Context(), req.Username, req.Password, r.UserAgent())
	if err != nil {
		if errors.Is(err, auth.ErrInvalidCredentials) {
			s.writeError(w, r, http.StatusUnauthorized, "INVALID_CREDENTIALS", "unknown user or wrong password")
			return
		}
		if errors.Is(err, auth.ErrUserDisabled) {
			s.writeError(w, r, http.StatusUnauthorized, "ACCOUNT_DISABLED", "this account is disabled")
			return
		}
		s.mapAuthError(w, r, err)
		return
	}

	http.SetCookie(w, s.sessionCookie(r, token))
	writeJSON(w, http.StatusOK, loginResponse{
		Token:     token,
		ExpiresAt: sess.ExpiresAt,
		User:      fromUser(user),
	})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	token, _ := r.Context().Value(ctxSessionToken).(string)
	if err := s.Auth.Logout(r.Context(), token); err != nil {
		s.writeError(w, r, http.StatusUnauthorized, "SESSION_INVALID", "no active session")
		return
	}
	cleared := s.sessionCookie(r, "")
	cleared.MaxAge = -1
	http.SetCookie(w, cleared)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u, ok := currentUser(r)
	if !ok {
		s.writeError(w, r, http.StatusUnauthorized, "SESSION_INVALID", "no active session")
		return
	}
	writeJSON(w, http.StatusOK, fromUser(u))
}

func (s *Server) mapAuthError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, auth.ErrInvalidUsername):
		s.writeError(w, r, http.StatusBadRequest, "INVALID_USERNAME", "username must be 3-32 chars of [A-Za-z0-9._-]")
	case errors.Is(err, auth.ErrInvalidPassword):
		s.writeError(w, r, http.StatusBadRequest, "INVALID_PASSWORD", "password must be at least 8 characters")
	case errors.Is(err, auth.ErrInvalidEmail):
		s.writeError(w, r, http.StatusBadRequest, "INVALID_EMAIL", "invalid email address")
	case errors.Is(err, auth.ErrAlreadyInitialized):
		s.writeError(w, r, http.StatusConflict, "ALREADY_INITIALIZED", "instance already has an admin")
	case errors.Is(err, auth.ErrNotInitialized):
		s.writeError(w, r, http.StatusConflict, "NOT_INITIALIZED", "instance has no admin account yet")
	case errors.Is(err, auth.ErrUserExists):
		s.writeError(w, r, http.StatusConflict, "USERNAME_TAKEN", "username already in use")
	case errors.Is(err, auth.ErrEmailTaken):
		s.writeError(w, r, http.StatusConflict, "EMAIL_TAKEN", "email already in use")
	default:
		s.writeError(w, r, http.StatusInternalServerError, "INTERNAL", "internal error")
	}
}

// --- DTOs ---

type userResponse struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Email       string `json:"email"`
	HasPassword bool   `json:"has_password"`
	Role        string `json:"role"`
	Status      string `json:"status"`
	Locale      string `json:"locale"`
	CreatedAt   string `json:"created_at"`
}

func fromUser(u auth.User) userResponse {
	return userResponse{
		ID:          u.ID,
		Username:    u.Username,
		DisplayName: u.DisplayName,
		Email:       u.Email,
		HasPassword: u.PasswordHash != "",
		Role:        string(u.Role),
		Status:      string(u.Status),
		Locale:      u.Locale,
		CreatedAt:   u.CreatedAt.Format("2006-01-02T15:04:05Z"),
	}
}

type loginResponse struct {
	Token     string       `json:"token"`
	ExpiresAt time.Time    `json:"expires_at"`
	User      userResponse `json:"user"`
}

// --- middleware ---

func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Content-Security-Policy",
			"default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'")
		next.ServeHTTP(w, r)
	})
}

// requirePublicOrigin blocks cross-site browser POSTs (e.g. text/plain form
// login CSRF) on unauthenticated state-changing endpoints. When allowExtension
// is true, browser extension origins are accepted so the extension can pair.
func (s *Server) requirePublicOrigin(allowExtension bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isSafeMethod(r.Method) && !s.Deploy.sameOrigin(r) {
				if !(allowExtension && isExtensionOrigin(r)) {
					s.writeError(w, r, http.StatusForbidden, "ORIGIN_MISMATCH",
						"this request did not come from the instance's own origin")
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// requireAdminMiddleware enforces admin role at the router level for all admin
// endpoints.
func (s *Server) requireAdminMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := requireAdmin(s, w, r); !ok {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// requireSession resolves a web session from the cookie or a Bearer token.
func (s *Server) requireSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		if token == "" {
			if c, err := r.Cookie(SessionCookie); err == nil {
				token = c.Value
			}
			// Only the cookie path needs this. A request carrying a bearer
			// secret (web API token, device credential) cannot be produced by
			// a foreign page, so it is left to requireScope.
			if token != "" && !isSafeMethod(r.Method) && !s.Deploy.sameOrigin(r) {
				s.writeError(w, r, http.StatusForbidden, "ORIGIN_MISMATCH",
					"this request did not come from the instance's own origin")
				return
			}
		}
		if token == "" {
			s.writeError(w, r, http.StatusUnauthorized, "UNAUTHENTICATED", "session required")
			return
		}
		sess, user, err := s.Auth.VerifySession(r.Context(), token)
		if err != nil {
			s.writeError(w, r, http.StatusUnauthorized, "SESSION_INVALID", "invalid or expired session")
			return
		}
		ctx := context.WithValue(r.Context(), ctxUser, user)
		ctx = context.WithValue(ctx, ctxSessionToken, token)
		ctx = context.WithValue(ctx, ctxSessionID, sess.ID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// requireScope guards one domain capability. A web session carries its
// user's own authority; an API token carries only the capability it was
// minted with, and the space boundary is enforced separately by
// requireSpaceAccess. Credentials are typed by scheme: a token secret is
// never a session and a session is never a token.
func (s *Server) requireScope(scope token.Scope) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			secret := bearerToken(r)
			if !strings.HasPrefix(secret, token.SecretPrefix) {
				s.requireSession(next).ServeHTTP(w, r)
				return
			}
			principal, err := s.Tokens.Verify(r.Context(), secret)
			if err != nil {
				s.writeError(w, r, http.StatusUnauthorized, "TOKEN_INVALID", "unknown, expired, revoked, or account-disabled token")
				return
			}
			user, err := s.Auth.UserByID(r.Context(), string(principal.UserID))
			if err != nil {
				s.writeError(w, r, http.StatusUnauthorized, "TOKEN_INVALID", "unknown, expired, revoked, or account-disabled token")
				return
			}
			if !principal.Allows(scope) {
				s.writeError(w, r, http.StatusForbidden, "SCOPE_DENIED", "this token does not carry "+string(scope))
				return
			}
			ctx := context.WithValue(r.Context(), ctxUser, user)
			ctx = context.WithValue(ctx, ctxAPIToken, principal)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// requireDevice resolves a device credential from the Bearer token.
func (s *Server) requireDevice(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		if token == "" {
			s.writeError(w, r, http.StatusUnauthorized, "UNAUTHENTICATED", "device credential required")
			return
		}
		dev, _, err := s.Devices.Authenticate(r.Context(), token)
		if err != nil {
			if errors.Is(err, device.ErrAccountDisabled) {
				// 403, not 401: the credential is real and stays valid, the
				// account behind it is switched off. The extension must not
				// read this as "re-pair me".
				s.writeError(w, r, http.StatusForbidden, "ACCOUNT_DISABLED", "this account is disabled")
				return
			}
			s.writeError(w, r, http.StatusUnauthorized, "DEVICE_CREDENTIAL_INVALID", "invalid device credential")
			return
		}
		ctx := context.WithValue(r.Context(), ctxDevice, dev)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func bearerToken(r *http.Request) string {
	authz := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(authz) > len(prefix) && authz[:len(prefix)] == prefix {
		return authz[len(prefix):]
	}
	return ""
}
