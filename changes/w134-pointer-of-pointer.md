- **A compaction never saves a pointer in place of the message it points to.**
  A retry compaction (after a provider refused a request as too long) could
  save an earlier "[Full user message saved verbatim to …/message-2.txt…]"
  pointer to a new `message-3.txt` and replace it with a pointer to that file.
  The model then searched `message-3.txt` for the pasted document and found
  only the old pointer. A message already saved to a file is now never saved
  again, and a message is saved only when its pointer is shorter than it is
  (w134).
