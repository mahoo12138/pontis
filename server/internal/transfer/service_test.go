package transfer

import (
	"context"
	"testing"
	"time"

	"pontis/internal/canonical"
)

type stubTreeSource struct {
	space canonical.SyncSpace
}

func (s stubTreeSource) Space(ctx context.Context, id canonical.SpaceID) (canonical.SyncSpace, error) {
	return s.space, nil
}

func (s stubTreeSource) SnapshotTree(ctx context.Context, space canonical.SpaceID) (canonical.SyncSpace, []canonical.Node, []canonical.RootSlot, error) {
	return s.space, nil, nil, nil
}

func TestPreviewEnforcesMaxPlansCap(t *testing.T) {
	svc := NewService(stubTreeSource{
		space: canonical.SyncSpace{
			ID:              "space-1",
			Name:            "Personal",
			Epoch:           1,
			CurrentRevision: 1,
		},
	}, nil, nil)
	svc.MaxPlans = 3

	sample := "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n    <DT><A HREF=\"https://example.com\">Example</A>\n</DL><p>\n"
	ids := make([]string, 0, 5)
	for i := 0; i < 5; i++ {
		p, err := svc.Preview(context.Background(), "space-1", FormatNetscapeHTML, sample)
		if err != nil {
			t.Fatalf("preview %d: %v", i, err)
		}
		ids = append(ids, p.ID)
		// Ensure strictly monotonic CreatedAt for deterministic oldest eviction.
		time.Sleep(time.Millisecond)
	}

	svc.mu.Lock()
	gotLen := len(svc.plans)
	_, hasOldest := svc.plans[ids[0]]
	_, hasSecond := svc.plans[ids[1]]
	_, hasNewest := svc.plans[ids[4]]
	svc.mu.Unlock()

	if gotLen != 3 {
		t.Fatalf("plans len = %d, want 3", gotLen)
	}
	if hasOldest || hasSecond {
		t.Fatalf("expected oldest plans %s/%s to be evicted", ids[0], ids[1])
	}
	if !hasNewest {
		t.Fatalf("expected newest plan %s to be retained", ids[4])
	}
}
