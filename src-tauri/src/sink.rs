//! Merging of streaming block updates: the host batches a conversation's
//! events and ships them every few milliseconds, so a fast stream costs one
//! message per frame, not one per token.

use glaude_core::model::ConvEvent;

/// Merge `next` into the queue: a block update or an output chunk joins the
/// latest queued event of the same item, even with other events queued
/// after it (a token count is queued between nearly every two text
/// deltas), and a token count replaces the queued one. An `Item` or `Reset`
/// for the item ends merging, so updates never jump over a replacement.
pub(crate) fn push_merged(queue: &mut Vec<ConvEvent>, next: ConvEvent) {
    match next {
        ConvEvent::Blocks { id, from, blocks } => {
            if let Some(ConvEvent::Blocks {
                from: pfrom,
                blocks: pblocks,
                ..
            }) = last_of(queue, &id)
            {
                if from <= *pfrom {
                    *pfrom = from;
                    *pblocks = blocks;
                } else {
                    pblocks.truncate(from - *pfrom);
                    pblocks.extend(blocks);
                }
                return;
            }
            queue.push(ConvEvent::Blocks { id, from, blocks });
        }
        ConvEvent::Output { id, chunk } => {
            if let Some(ConvEvent::Output { chunk: prev, .. }) = last_of(queue, &id) {
                prev.push_str(&chunk);
                return;
            }
            queue.push(ConvEvent::Output { id, chunk });
        }
        ConvEvent::Tokens { tokens } => {
            if let Some(ConvEvent::Tokens { tokens: prev }) = queue
                .iter_mut()
                .rev()
                .find(|e| matches!(e, ConvEvent::Tokens { .. }))
            {
                *prev = tokens;
                return;
            }
            queue.push(ConvEvent::Tokens { tokens });
        }
        other => queue.push(other),
    }
}

/// The latest queued event about item `id`, if nothing replaced the item
/// after it.
fn last_of<'a>(queue: &'a mut [ConvEvent], id: &str) -> Option<&'a mut ConvEvent> {
    let at = queue.iter().rposition(|e| match e {
        ConvEvent::Blocks { id: i, .. } | ConvEvent::Output { id: i, .. } => i == id,
        ConvEvent::Item { item } => item.id() == id,
        ConvEvent::Reset { .. } => true,
        _ => false,
    })?;
    match &queue[at] {
        ConvEvent::Blocks { .. } | ConvEvent::Output { .. } => Some(&mut queue[at]),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use glaude_core::bidi::Dir;
    use glaude_core::model::Block;

    fn b(t: &str) -> Block {
        Block {
            html: t.into(),
            dir: Dir::Ltr,
        }
    }

    #[test]
    fn merges_tail_updates() {
        let mut q = Vec::new();
        push_merged(
            &mut q,
            ConvEvent::Blocks {
                id: "a".into(),
                from: 0,
                blocks: vec![b("1")],
            },
        );
        push_merged(
            &mut q,
            ConvEvent::Blocks {
                id: "a".into(),
                from: 0,
                blocks: vec![b("12")],
            },
        );
        push_merged(
            &mut q,
            ConvEvent::Blocks {
                id: "a".into(),
                from: 1,
                blocks: vec![b("x")],
            },
        );
        assert_eq!(q.len(), 1);
        match &q[0] {
            ConvEvent::Blocks { from, blocks, .. } => {
                assert_eq!(*from, 0);
                assert_eq!(
                    blocks.iter().map(|b| b.html.as_str()).collect::<Vec<_>>(),
                    ["12", "x"]
                );
            }
            _ => unreachable!(),
        }
    }

    fn blocks(id: &str, from: usize, t: &str) -> ConvEvent {
        ConvEvent::Blocks {
            id: id.into(),
            from,
            blocks: vec![b(t)],
        }
    }

    #[test]
    fn merges_across_token_counts_and_other_items() {
        let mut q = Vec::new();
        push_merged(&mut q, blocks("a", 0, "1"));
        push_merged(&mut q, ConvEvent::Tokens { tokens: 10 });
        push_merged(&mut q, blocks("b", 0, "other"));
        push_merged(&mut q, blocks("a", 0, "12"));
        push_merged(&mut q, ConvEvent::Tokens { tokens: 20 });
        assert_eq!(q.len(), 3);
        assert!(matches!(&q[0], ConvEvent::Blocks { blocks, .. } if blocks[0].html == "12"));
        assert!(matches!(q[1], ConvEvent::Tokens { tokens: 20 }));
    }

    #[test]
    fn does_not_merge_over_an_item_replacement() {
        let mut q = Vec::new();
        push_merged(&mut q, blocks("a", 0, "1"));
        push_merged(
            &mut q,
            ConvEvent::Item {
                item: glaude_core::model::Item::System {
                    id: "a".into(),
                    text: "x".into(),
                    level: Default::default(),
                },
            },
        );
        push_merged(&mut q, blocks("a", 0, "2"));
        assert_eq!(q.len(), 3);
    }

    #[test]
    fn joins_output_chunks() {
        let mut q = Vec::new();
        for c in ["a", "b", "c"] {
            push_merged(
                &mut q,
                ConvEvent::Output {
                    id: "t".into(),
                    chunk: c.into(),
                },
            );
            push_merged(&mut q, ConvEvent::Tokens { tokens: 1 });
        }
        assert_eq!(q.len(), 2);
        assert!(matches!(&q[0], ConvEvent::Output { chunk, .. } if chunk == "abc"));
    }
}
