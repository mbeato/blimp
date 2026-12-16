// Buffer live arrivals until all earlier pages have arrived. Sequence numbers start at 1 per channel.
export class Timeline {
  messages = [];
  pending = new Map();

  add(batch) {
    for (const message of batch)
      if (message.seq > this.messages.length) this.pending.set(message.seq, message);
    while (this.pending.has(this.messages.length + 1)) {
      this.messages.push(this.pending.get(this.messages.length + 1));
      this.pending.delete(this.messages.length);
    }
  }
}
