//! Where a bubble goes: an edge of the monitor under the cursor, inside its work area, or a free
//! floating body after the user drags it away from every edge. All values are CSS pixels, the unit
//! the page lays itself out in and reports its height in; `bubble::Screen` converts to physical
//! pixels using the WebView's `devicePixelRatio`.

use rand::Rng;
use serde::Serialize;

pub const WIDTH: f64 = 720.0;
/// The bubble sizes itself to its content so the sheet's padding stays equal on all four sides;
/// the floor only keeps the silhouette well-formed (the tail strip plus a rounded corner).
pub const MIN_HEIGHT: f64 = 160.0;
pub const MAX_HEIGHT: f64 = 800.0;
/// Gap between the bubble and the work-area edge on the sides without the tail.
pub const MARGIN: f64 = 24.0;
/// How far outside its final position the slide-in starts.
pub const SLIDE: f64 = 140.0;
/// Room on the edge side of the window for the tail that points at the screen edge.
pub const TAIL: f64 = 30.0;
/// Base width of that tail (the page draws the same outline).
pub const TAIL_WIDTH: f64 = 54.0;
/// Radius of the tail's round tip: it ends in a cap, not a point.
pub const TAIL_CAP: f64 = 9.0;
/// How far the flanks run inwards along the body edge before they lift, so the base has no kink.
pub const TAIL_FLARE: f64 = 10.0;
/// Vertical reach of the flank's second control point above the cap start.
pub const TAIL_SHOULDER: f64 = 12.0;
/// The four constants above describe one curve; `bubble.js` draws the same outline and the XShape
/// cutter in `platform.rs` inverts the same cubic, or the drawn tail and the window cut disagree
/// and the leftover strip shows as black.
const CURSOR_CLEARANCE: f64 = 80.0;

/// Drag: snap to an edge from this distance (CSS px) and keep it until the object is this far away,
/// so a drag near a corner does not flicker between docked and floating.
pub const SNAP: f64 = 40.0;
pub const SNAP_RELEASE: f64 = 56.0;

/// The mini bubble the sheet grows out of: a small body in the sheet's own body strip, carrying the
/// same tail. `span` keeps a straight edge long enough for the whole tail base
/// (`span - 2 * radius >= TAIL_WIDTH`), so the junction has the same shape as the grown sheet's.
/// `bubble.js` mirrors these three values.
pub const MINI_SPAN: f64 = 80.0;
/// Deepest the mini body gets: the page pulses it 16 px shallower than this, never deeper, so the
/// shaped-window cut (which cannot be redrawn every frame) always covers the breathing outline.
pub const MINI_DEPTH: f64 = 72.0;
pub const MINI_RADIUS: f64 = 12.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Top,
    Right,
    Bottom,
    Left,
}

const EDGES: [Edge; 4] = [Edge::Top, Edge::Right, Edge::Bottom, Edge::Left];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    fn distance_to(&self, point: (f64, f64)) -> f64 {
        let dx = (self.x - point.0).max(point.0 - (self.x + self.w)).max(0.0);
        let dy = (self.y - point.1).max(point.1 - (self.y + self.h)).max(0.0);
        (dx * dx + dy * dy).sqrt()
    }
}

/// Edge-docked placement (auto-chosen or snapped during a drag) or a free floating body whose
/// top-left is an absolute CSS-px screen coordinate. Free bodies have no tail and their window is
/// the body itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Placement {
    Edge { edge: Edge, along: f64 },
    Free { x: f64, y: f64 },
}

impl Placement {
    pub fn edge(self) -> Option<Edge> {
        match self {
            Self::Edge { edge, .. } => Some(edge),
            Self::Free { .. } => None,
        }
    }

    pub fn along(self) -> f64 {
        match self {
            Self::Edge { along, .. } => along,
            Self::Free { .. } => 0.5,
        }
    }

    /// Where the tail sits along the window side that faces the screen edge (0..1).
    pub fn tail(self) -> Option<f64> {
        self.edge().map(|_| 0.2 + 0.6 * self.along())
    }

    /// Tail fraction used while dragging; a free body starts at the middle.
    pub fn tail_fraction(self) -> f64 {
        self.tail().unwrap_or(0.5)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DragAnchor {
    /// The sheet body: the pointer grabbed a point on the card area.
    Body,
    /// The breathing mini bubble: the pointer grabbed its centre.
    Mini,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DragGeometry {
    /// Final body rect in CSS px on the target screen.
    pub body: Rect,
    /// `Some(edge)` when the body is docked to that work-area edge.
    pub snapped: Option<Edge>,
}

/// Window size including the tail strip for an edge placement.
pub fn window_size(edge: Edge, body_height: f64) -> (f64, f64) {
    match edge {
        Edge::Top | Edge::Bottom => (WIDTH, body_height + TAIL),
        Edge::Left | Edge::Right => (WIDTH + TAIL, body_height),
    }
}

/// Window size for either placement; a free window is exactly its body.
pub fn window_size_for(placement: Placement, body_height: f64) -> (f64, f64) {
    match placement {
        Placement::Edge { edge, .. } => window_size(edge, body_height),
        Placement::Free { .. } => (WIDTH, body_height),
    }
}

fn clamp_axis(value: f64, start: f64, length: f64, size: f64) -> f64 {
    let max = start + length - size;
    if max <= start {
        start
    } else {
        value.clamp(start, max)
    }
}

/// Where the tail sits along the window side that faces the screen edge, in CSS px, kept far
/// enough from the corners for the whole tail base. `bubble.js` and `platform.rs` clamp with the
/// same rule; the mini bubble the sheet grows out of is centred here.
pub fn tail_center(edge: Edge, size: (f64, f64), along: f64) -> f64 {
    let span = match edge {
        Edge::Top | Edge::Bottom => size.0,
        Edge::Left | Edge::Right => size.1,
    };
    ((0.2 + 0.6 * along) * span).clamp(TAIL_WIDTH / 2.0, span - TAIL_WIDTH / 2.0)
}

/// Clamp the body height so the window always fits inside the work area.
pub fn clamp_height(height: f64, work: Rect) -> f64 {
    let room = (work.h - TAIL - MARGIN).max(120.0);
    height.clamp(MIN_HEIGHT.min(room), MAX_HEIGHT.min(room))
}

/// The tail points at the work-area edge and its tip touches it; the other sides keep `MARGIN`.
/// A free placement is simply clamped into the work area.
pub fn final_rect(work: Rect, size: (f64, f64), placement: Placement) -> Rect {
    let (w, h) = size;
    match placement {
        Placement::Edge { edge, along } => {
            let span = |start: f64, length: f64, size: f64| {
                let lo = start + MARGIN;
                let hi = start + length - MARGIN - size;
                if hi <= lo {
                    start + ((length - size) / 2.0).max(0.0)
                } else {
                    lo + along.clamp(0.0, 1.0) * (hi - lo)
                }
            };
            let (x, y) = match edge {
                Edge::Top => (span(work.x, work.w, w), work.y),
                Edge::Bottom => (span(work.x, work.w, w), work.y + work.h - h),
                Edge::Left => (work.x, span(work.y, work.h, h)),
                Edge::Right => (work.x + work.w - w, span(work.y, work.h, h)),
            };
            Rect { x, y, w, h }
        }
        Placement::Free { x, y } => Rect {
            x: clamp_axis(x, work.x, work.w, w),
            y: clamp_axis(y, work.y, work.h, h),
            w,
            h,
        },
    }
}

/// The tail centre of `rect`, as a screen coordinate along the screen edge it points at.
pub fn tail_screen(rect: Rect, placement: Placement) -> Option<f64> {
    let edge = placement.edge()?;
    let center = tail_center(edge, (rect.w, rect.h), placement.along());
    Some(match edge {
        Edge::Top | Edge::Bottom => rect.x + center,
        Edge::Left | Edge::Right => rect.y + center,
    })
}

/// `final_rect`, but with the tail tip pinned to `tail` (a screen coordinate along the edge): the
/// breathing bubble and the sheet it grows into keep one tail spot while the body height settles,
/// so nothing slides out from under the pointer when the content arrives. A free body keeps its
/// top-left and is only clamped into the work area.
pub fn place(work: Rect, size: (f64, f64), placement: Placement, tail: f64) -> Rect {
    let (w, h) = size;
    let (edge, along) = match placement {
        Placement::Edge { edge, along } => (edge, along),
        Placement::Free { .. } => return final_rect(work, size, placement),
    };
    let (start, length, span) = match edge {
        Edge::Top | Edge::Bottom => (work.x, work.w, w),
        Edge::Left | Edge::Right => (work.y, work.h, h),
    };
    let lo = start + MARGIN;
    let hi = start + length - MARGIN - span;
    let along = if hi <= lo {
        start + ((length - span) / 2.0).max(0.0)
    } else {
        (tail - tail_center(edge, size, along)).clamp(lo, hi)
    };
    let (x, y) = match edge {
        Edge::Top => (along, work.y),
        Edge::Bottom => (along, work.y + work.h - h),
        Edge::Left => (work.x, along),
        Edge::Right => (work.x + work.w - w, along),
    };
    Rect { x, y, w, h }
}

/// The body part of a window rect: an edge window carries a `TAIL` strip on the screen side.
pub fn body_rect(window: Rect, placement: Placement) -> Rect {
    match placement {
        Placement::Edge { edge, .. } => match edge {
            Edge::Top => Rect {
                y: window.y + TAIL,
                h: window.h - TAIL,
                ..window
            },
            Edge::Bottom => Rect {
                h: window.h - TAIL,
                ..window
            },
            Edge::Left => Rect {
                x: window.x + TAIL,
                w: window.w - TAIL,
                ..window
            },
            Edge::Right => Rect {
                w: window.w - TAIL,
                ..window
            },
        },
        Placement::Free { .. } => window,
    }
}

/// The window rect that contains `body`, adding the tail strip on the screen side for edge
/// placements.
pub fn window_rect(body: Rect, placement: Placement) -> Rect {
    match placement {
        Placement::Edge { edge, .. } => match edge {
            Edge::Top => Rect {
                y: body.y - TAIL,
                h: body.h + TAIL,
                ..body
            },
            Edge::Bottom => Rect {
                h: body.h + TAIL,
                ..body
            },
            Edge::Left => Rect {
                x: body.x - TAIL,
                w: body.w + TAIL,
                ..body
            },
            Edge::Right => Rect {
                w: body.w + TAIL,
                ..body
            },
        },
        Placement::Free { .. } => body,
    }
}

/// Distance from the visible object to a work-area edge (0 when it touches or crosses it).
fn edge_gap(object: Rect, work: Rect, edge: Edge) -> f64 {
    match edge {
        Edge::Top => (object.y - work.y).max(0.0),
        Edge::Bottom => ((work.y + work.h) - (object.y + object.h)).max(0.0),
        Edge::Left => (object.x - work.x).max(0.0),
        Edge::Right => ((work.x + work.w) - (object.x + object.w)).max(0.0),
    }
}

/// The closest work-area edge to the body (used for the future slide-out direction of a free
/// bubble).
pub fn nearest_edge(body: Rect, work: Rect) -> Edge {
    EDGES
        .iter()
        .copied()
        .min_by(|a, b| {
            edge_gap(body, work, *a)
                .partial_cmp(&edge_gap(body, work, *b))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(Edge::Bottom)
}

/// Resolve one drag frame.
///
/// `frame` is the pointer position in CSS px minus the grab offset: the body's top-left for
/// `DragAnchor::Body`, or the mini bubble's centre for `DragAnchor::Mini`. The visible object is
/// the sheet body or the 80x72 mini respectively; when its nearest edge is within `SNAP` (or
/// `SNAP_RELEASE` for the currently snapped edge) the body is pinned `TAIL` px inside that edge and
/// the tail keeps `tail_fraction`; otherwise the body floats and is clamped into the work area.
pub fn drag_geometry(
    anchor: DragAnchor,
    frame: (f64, f64),
    size: (f64, f64),
    work: Rect,
    current: Option<Edge>,
    tail_fraction: f64,
) -> DragGeometry {
    let (w, h) = size;
    let visible = match anchor {
        DragAnchor::Body => Rect {
            x: frame.0,
            y: frame.1,
            w,
            h,
        },
        DragAnchor::Mini => Rect {
            x: frame.0 - MINI_SPAN / 2.0,
            y: frame.1 - MINI_DEPTH / 2.0,
            w: MINI_SPAN,
            h: MINI_DEPTH,
        },
    };
    let mut best: Option<(Edge, f64)> = None;
    for edge in EDGES {
        let gap = edge_gap(visible, work, edge);
        let limit = if Some(edge) == current {
            SNAP_RELEASE
        } else {
            SNAP
        };
        if gap > limit {
            continue;
        }
        let better = match best {
            None => true,
            Some((best_edge, best_gap)) => {
                gap < best_gap || (gap == best_gap && Some(edge) == current && Some(best_edge) != current)
            }
        };
        if better {
            best = Some((edge, gap));
        }
    }

    let Some((edge, _)) = best else {
        let (x, y) = match anchor {
            DragAnchor::Body => (frame.0, frame.1),
            DragAnchor::Mini => (frame.0 - w / 2.0, frame.1 - h / 2.0),
        };
        return DragGeometry {
            body: Rect {
                x: clamp_axis(x, work.x, work.w, w),
                y: clamp_axis(y, work.y, work.h, h),
                w,
                h,
            },
            snapped: None,
        };
    };

    let (mut x, mut y) = match anchor {
        DragAnchor::Body => (frame.0, frame.1),
        DragAnchor::Mini => match edge {
            Edge::Top | Edge::Bottom => (frame.0 - tail_fraction * w, frame.1 - h / 2.0),
            Edge::Left | Edge::Right => (frame.0 - w / 2.0, frame.1 - tail_fraction * h),
        },
    };
    match edge {
        Edge::Top => y = work.y + TAIL,
        Edge::Bottom => y = work.y + work.h - TAIL - h,
        Edge::Left => x = work.x + TAIL,
        Edge::Right => x = work.x + work.w - TAIL - w,
    }
    DragGeometry {
        body: Rect {
            x: clamp_axis(x, work.x, work.w, w),
            y: clamp_axis(y, work.y, work.h, h),
            w,
            h,
        },
        snapped: Some(edge),
    }
}

/// The same rectangle pushed `SLIDE` px towards (and past) its screen edge.
pub fn start_rect(target: Rect, edge: Edge) -> Rect {
    let (dx, dy) = match edge {
        Edge::Top => (0.0, -SLIDE),
        Edge::Bottom => (0.0, SLIDE),
        Edge::Left => (-SLIDE, 0.0),
        Edge::Right => (SLIDE, 0.0),
    };
    Rect {
        x: target.x + dx,
        y: target.y + dy,
        ..target
    }
}

/// Random edge (never `last_edge` twice in a row) and offset, keeping clear of the cursor.
pub fn choose<R: Rng>(
    rng: &mut R,
    work: Rect,
    body_height: f64,
    cursor: Option<(f64, f64)>,
    last_edge: Option<Edge>,
) -> Placement {
    let edges: Vec<Edge> = EDGES
        .iter()
        .copied()
        .filter(|edge| Some(*edge) != last_edge)
        .collect();
    let mut fallback = None;
    for _ in 0..16 {
        let placement = Placement::Edge {
            edge: edges[rng.gen_range(0..edges.len())],
            along: rng.gen_range(0.05..0.95),
        };
        let rect = final_rect(work, window_size_for(placement, body_height), placement);
        match cursor {
            Some(point) if rect.distance_to(point) < CURSOR_CLEARANCE => {
                fallback.get_or_insert(placement);
            }
            _ => return placement,
        }
    }
    fallback.unwrap_or(Placement::Edge {
        edge: edges[0],
        along: 0.5,
    })
}

/// Ease-out cubic for the slide; a linear window move reads as a jump.
pub fn ease(t: f64) -> f64 {
    1.0 - (1.0 - t).powi(3)
}

/// Ease-out positions from `from` to `to` in `steps` moves (X11 stutters with many more).
pub fn slide_path(from: Rect, to: Rect, steps: usize) -> Vec<(f64, f64)> {
    (1..=steps)
        .map(|step| {
            let eased = ease(step as f64 / steps as f64);
            (
                from.x + (to.x - from.x) * eased,
                from.y + (to.y - from.y) * eased,
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::mock::StepRng;
    use rand::SeedableRng;

    const WORK: Rect = Rect {
        x: 0.0,
        y: 0.0,
        w: 1920.0,
        h: 1050.0,
    };

    fn inside(rect: Rect, work: Rect) -> bool {
        rect.x >= work.x
            && rect.y >= work.y
            && rect.x + rect.w <= work.x + work.w
            && rect.y + rect.h <= work.y + work.h
    }

    fn docked(edge: Edge, along: f64) -> Placement {
        Placement::Edge { edge, along }
    }

    #[test]
    fn final_rect_stays_in_work_area_for_every_edge() {
        for edge in EDGES {
            for along in [0.0, 0.5, 1.0] {
                let placement = docked(edge, along);
                let rect = final_rect(WORK, window_size_for(placement, 560.0), placement);
                assert!(inside(rect, WORK), "{edge:?} {along} {rect:?}");
            }
        }
    }

    #[test]
    fn negative_monitor_coordinates_are_fine() {
        let left = Rect {
            x: -1280.0,
            y: -200.0,
            w: 1280.0,
            h: 1000.0,
        };
        let rect = final_rect(left, window_size(Edge::Left, 300.0), docked(Edge::Left, 0.3));
        assert!(inside(rect, left));
        assert_eq!(rect.x, -1280.0);
    }

    #[test]
    fn tail_tip_touches_the_edge() {
        for edge in EDGES {
            let placement = docked(edge, 0.5);
            let rect = final_rect(WORK, window_size_for(placement, 560.0), placement);
            match edge {
                Edge::Top => assert_eq!(rect.y, WORK.y),
                Edge::Bottom => assert_eq!(rect.y + rect.h, WORK.y + WORK.h),
                Edge::Left => assert_eq!(rect.x, WORK.x),
                Edge::Right => assert_eq!(rect.x + rect.w, WORK.x + WORK.w),
            }
        }
    }

    #[test]
    fn height_is_clamped_to_small_screens() {
        let small = Rect {
            x: 0.0,
            y: 0.0,
            w: 1024.0,
            h: 400.0,
        };
        let height = clamp_height(560.0, small);
        assert!(height + TAIL + MARGIN <= 400.0);
        assert_eq!(clamp_height(100.0, WORK), MIN_HEIGHT);
    }

    #[test]
    fn the_tail_stays_put_when_the_body_height_changes() {
        for edge in EDGES {
            let placement = docked(edge, 0.2);
            let first = final_rect(WORK, window_size_for(placement, 460.0), placement);
            let tail = tail_screen(first, placement).unwrap();
            for height in [160.0, 300.0, 460.0, 700.0] {
                let rect = place(WORK, window_size_for(placement, height), placement, tail);
                assert!(inside(rect, WORK), "{edge:?} {height} {rect:?}");
                let moved = (tail_screen(rect, placement).unwrap() - tail).abs();
                // Clamping only bites where the anchor would push the window past a margin.
                let span = match edge {
                    Edge::Top | Edge::Bottom => rect.w,
                    Edge::Left | Edge::Right => rect.h,
                };
                let center = tail_center(edge, (rect.w, rect.h), placement.along());
                let room = match edge {
                    Edge::Top | Edge::Bottom => (WORK.x + MARGIN, WORK.x + WORK.w - MARGIN - span),
                    Edge::Left | Edge::Right => (WORK.y + MARGIN, WORK.y + WORK.h - MARGIN - span),
                };
                if (tail - center) > room.0 && (tail - center) < room.1 {
                    assert!(moved < 0.001, "{edge:?} {height} moved {moved}");
                }
            }
        }
    }

    #[test]
    fn never_the_same_edge_twice_and_away_from_cursor() {
        let mut rng = rand::rngs::StdRng::seed_from_u64(7);
        for _ in 0..200 {
            let placement = choose(&mut rng, WORK, 300.0, Some((960.0, 30.0)), Some(Edge::Bottom));
            assert_ne!(placement.edge(), Some(Edge::Bottom));
            let rect = final_rect(WORK, window_size_for(placement, 300.0), placement);
            assert!(rect.distance_to((960.0, 30.0)) >= CURSOR_CLEARANCE);
        }
    }

    #[test]
    fn falls_back_when_the_cursor_blocks_everything() {
        let tiny = Rect {
            x: 0.0,
            y: 0.0,
            w: 520.0,
            h: 320.0,
        };
        let mut rng = StepRng::new(0, 1);
        let placement = choose(&mut rng, tiny, 220.0, Some((260.0, 160.0)), None);
        assert!(placement.along() >= 0.0);
    }

    #[test]
    fn slide_starts_outside_and_ends_on_target() {
        let target = final_rect(WORK, window_size(Edge::Right, 300.0), docked(Edge::Right, 0.5));
        let start = start_rect(target, Edge::Right);
        assert_eq!(start.x, target.x + SLIDE);
        let path = slide_path(start, target, 12);
        assert_eq!(path.len(), 12);
        assert_eq!(*path.last().unwrap(), (target.x, target.y));
    }

    #[test]
    fn free_placement_has_no_tail_and_clamps_into_the_work_area() {
        let placement = Placement::Free { x: 900.0, y: 400.0 };
        assert_eq!(placement.edge(), None);
        assert_eq!(placement.tail(), None);
        assert_eq!(window_size_for(placement, 300.0), (WIDTH, 300.0));
        let rect = final_rect(WORK, (WIDTH, 300.0), placement);
        assert_eq!((rect.x, rect.y), (900.0, 400.0));
        let clamped = final_rect(WORK, (WIDTH, 300.0), Placement::Free { x: 1800.0, y: -50.0 });
        assert!(inside(clamped, WORK));
        assert_eq!(clamped.x, WORK.w - WIDTH);
        assert_eq!(clamped.y, WORK.y);
    }

    #[test]
    fn window_and_body_round_trip() {
        for edge in EDGES {
            let placement = docked(edge, 0.4);
            let body = Rect {
                x: 200.0,
                y: 150.0,
                w: WIDTH,
                h: 420.0,
            };
            let window = window_rect(body, placement);
            assert_eq!(body_rect(window, placement), body);
            let back = window_rect(body_rect(window, placement), placement);
            assert_eq!(back, window);
        }
        let free = Placement::Free { x: 10.0, y: 20.0 };
        let body = Rect {
            x: 10.0,
            y: 20.0,
            w: WIDTH,
            h: 400.0,
        };
        assert_eq!(window_rect(body, free), body);
        assert_eq!(body_rect(body, free), body);
    }

    #[test]
    fn drag_snaps_near_an_edge_and_pins_the_tail_gap() {
        let geom = drag_geometry(
            DragAnchor::Body,
            (300.0, 10.0),
            (WIDTH, 400.0),
            WORK,
            None,
            0.5,
        );
        assert_eq!(geom.snapped, Some(Edge::Top));
        assert_eq!(geom.body.y, WORK.y + TAIL);
        assert_eq!(geom.body.x, 300.0);
        assert!(inside(geom.body, WORK));
    }

    #[test]
    fn drag_hysteresis_keeps_the_current_edge_until_release() {
        let near = drag_geometry(
            DragAnchor::Body,
            (300.0, 50.0),
            (WIDTH, 400.0),
            WORK,
            Some(Edge::Top),
            0.5,
        );
        assert_eq!(near.snapped, Some(Edge::Top));
        let far = drag_geometry(
            DragAnchor::Body,
            (300.0, 60.0),
            (WIDTH, 400.0),
            WORK,
            Some(Edge::Top),
            0.5,
        );
        assert_eq!(far.snapped, None);
    }

    #[test]
    fn dragging_away_from_edges_is_free_and_clamped() {
        let geom = drag_geometry(
            DragAnchor::Body,
            (600.0, 300.0),
            (WIDTH, 400.0),
            WORK,
            None,
            0.5,
        );
        assert_eq!(geom.snapped, None);
        assert_eq!((geom.body.x, geom.body.y), (600.0, 300.0));
        assert!(inside(geom.body, WORK));
    }

    #[test]
    fn mini_drag_keeps_the_tail_fraction_under_the_pointer() {
        let fraction = 0.3;
        let geom = drag_geometry(
            DragAnchor::Mini,
            (900.0, 20.0),
            (WIDTH, 400.0),
            WORK,
            None,
            fraction,
        );
        assert_eq!(geom.snapped, Some(Edge::Top));
        // The mini centre stays at the pointer along the edge.
        assert!((geom.body.x + fraction * WIDTH - 900.0).abs() < 0.001);
    }

    #[test]
    fn free_mini_drag_centres_the_body() {
        let geom = drag_geometry(
            DragAnchor::Mini,
            (900.0, 500.0),
            (WIDTH, 400.0),
            WORK,
            None,
            0.5,
        );
        assert_eq!(geom.snapped, None);
        assert!((geom.body.x + WIDTH / 2.0 - 900.0).abs() < 0.001);
        assert!((geom.body.y + 200.0 - 500.0).abs() < 0.001);
    }

    #[test]
    fn drag_works_on_a_negative_origin_monitor() {
        let work = Rect {
            x: -1920.0,
            y: 0.0,
            w: 1920.0,
            h: 1080.0,
        };
        let geom = drag_geometry(
            DragAnchor::Body,
            (-1900.0, 300.0),
            (WIDTH, 400.0),
            work,
            None,
            0.5,
        );
        assert_eq!(geom.snapped, Some(Edge::Left));
        assert_eq!(geom.body.x, work.x + TAIL);
        assert!(inside(geom.body, work));
    }

    #[test]
    fn nearest_edge_picks_the_closest_work_area_side() {
        let body = Rect {
            x: 100.0,
            y: 10.0,
            w: 300.0,
            h: 100.0,
        };
        assert_eq!(nearest_edge(body, WORK), Edge::Top);
        let body = Rect {
            x: 1700.0,
            y: 300.0,
            w: 200.0,
            h: 100.0,
        };
        assert_eq!(nearest_edge(body, WORK), Edge::Right);
    }
}
