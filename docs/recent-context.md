# Recent conversation context

Clara keeps a token-bounded suffix of whole transcript messages. The shared
**Recent conversation (% of context window)** setting under Context and
preferences defaults to **2.5%**. At a trusted 200,000-token window this gives a
5,000-token history allowance. A context override is bounded by the selected
model's actual capacity; with no override, router metadata supplies that capacity.

The provider's tokenizer measures candidate histories, including message framing
and projected tool evidence. Token costs are not estimated from character counts.
Oldest optional source messages leave as whole groups; native tool calls and
their results stay paired. The current request, its original procedure when
continuing it, and active tool exchanges remain intact even if they exceed this
history target. The complete prompt must still fit the model's input budget with
space reserved for its response. Zero retains only protected current work.

Prompt order is:

1. Instructions and the applicable tool schemas.
2. Retained recalled memories, independent of the recent history window.
3. This conversation's working note.
4. Selected recent messages and their bounded tool evidence.
5. Current runtime information and any continuation control.

Unchanged recalled evidence retains its order. New versions and confirmed
withdrawals are appended while Clara responds. When the next user message enters
the transcript, Clara removes superseded versions and confirmed withdrawals
before requesting related memories from Songya. Surviving records keep their
relative order. This cleanup runs once for that user message, including across
retries or owner replacement; assistant replies, tool continuations and repeated
previews do not trigger another cleanup. It does not remove distinct memories
or rewrite the stored conversation or Songya records.

If memory capacity is exhausted, context selection
never retains an older recalled version while omitting its newer correction or
withdrawal. Retrieval failures preserve previously emitted evidence with an
availability notice. All retained context remains subject to the full input budget.

The conversation note follows the existing instructions and memories so changing
it does not invalidate those earlier prompt sections. It records the current
goal, user constraints, decisions and unfinished threads. Clara can maintain it
with `conversation_memory_write` and read longer notes using
`conversation_memory_read`. Runtime snapshots and omission counters stay after
history rather than changing the stable instruction header.

Selected dialogue uses original visible wording, without switching to prepared
summaries as it ages. Ordinary response completion and chat opening no longer
queue automatic message-summary inference. Existing summaries and complete
transcripts remain stored; already accepted summary publications can settle.
Neither rolling selection nor token counting rewrites the transcript or makes a
model generation request.

Older discussion remains accessible through `read_chat_messages`,
`search_previous_chats` and `chat_read_file`. Bounded tool observations carry
`read_tool_result` references to their full originals. Read original sources when
exact wording or an earlier outcome matters.
