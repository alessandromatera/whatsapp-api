# WhatsApp nodes for Node-RED

Node-RED nodes that read the **unread** messages of your WhatsApp chats, private and groups. They link to your account as a device, like WhatsApp Web, through [Baileys](https://github.com/WhiskeySockets/Baileys).

The nodes only read. They never send messages and never mark a chat as read.

> Baileys is not an official WhatsApp API. Using it may be against WhatsApp's terms, and an account can be limited or banned.

## Nodes

| Node | What it does |
|---|---|
| **whatsapp unread** | On any input, returns the chats with unread messages |
| **whatsapp in** | Sends one message for each new message received |
| **whatsapp media** | Downloads a photo or a voice message as a Buffer |
| **account** (configuration) | The link to your phone, shared by the other nodes |

*whatsapp unread* and *whatsapp in* can be limited to private chats or groups, and to a list of chats to use or to leave out. Archived and locked chats are left out unless you include them.

## Requirements

- Node.js 22.13 or newer
- Node-RED 4 or newer

## Install

In the Node-RED editor, open **Manage palette > Install** and search for `@alessandromatera/node-red-whatsapp-api`, or run:

```bash
cd ~/.node-red
npm install @alessandromatera/node-red-whatsapp-api
```

Then restart Node-RED.

To build it from the source: `npm install`, `npm test`, `npm run build`, `npm pack`.

## Link your phone

1. Add a WhatsApp node, create its account and deploy.
2. Open the account again and click **Show a QR code** if there is none.
3. On the phone: WhatsApp > Settings > Linked devices > Link a device.

The link survives restarts. After linking, wait a minute or two for the chats to arrive.

## Output

**whatsapp unread** sets `msg.payload` to a list of chats:

```json
[
  {
    "id": "120000000000000001@g.us",
    "name": "Friends",
    "type": "group",
    "archived": false,
    "locked": false,
    "muted": false,
    "markedUnread": false,
    "unreadCount": 1,
    "messages": [
      {
        "id": "3EB0A1",
        "date": "2026-12-23T11:00:00.000Z",
        "senderId": "10000000000001@lid",
        "senderName": "Anna",
        "type": "text",
        "text": "Dinner at eight?"
      }
    ]
  }
]
```

`messages` is oldest first and holds the newest ones up to the limit set in the node; `unreadCount` counts them all. `msg.whatsapp` holds `chatCount`, `unreadCount` and `connected`. If the phone is not linked, the node raises an error that a *catch* node can handle.

**whatsapp in** sets `msg.payload` to the text, `msg.topic` to the chat name and `msg.whatsapp` to the message, with its chat in `msg.whatsapp.chat`.

**whatsapp media** needs `msg.payload = { chatId, id }`, the ids of a chat and of one of its messages, and returns the file as a Buffer in `msg.payload`. It raises an error if the file cannot be downloaded. Files over 20 MB are refused.

## Examples

In the Node-RED editor, open **Import > Examples**, or copy a file from the [`examples`](examples) folder. The note at the top of each flow says what to fill in.

- **Unread messages**: lists the unread messages of each chat when you press a button.
- **New messages**: shows each message as it arrives.
- **Download photos and voice messages**: saves the files of the unread chats in a folder.
- **Hourly summary on Telegram**: summarises the unread messages with [Ollama](https://ollama.com) and sends them to Telegram. It also needs the `node-red-contrib-telegrambot` nodes.

## Your data

Everything is in `whatsapp-sessions/<account id>.db` in the Node-RED folder: the keys of the linked device and the recent messages, unencrypted. Anyone who can read that file can read your WhatsApp, so keep it private and out of shared backups. Read messages are deleted after 7 days, or the time set in the account. Unread ones stay until you read them, up to 2000 per chat.

## License

MIT
