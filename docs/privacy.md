# 隐私政策 · Privacy Policy

[中文](#中文) · [English](#english)

## 中文

最后更新：2026 年 12 月 6 日。适用于 Lantern 的 Mac、Windows、iPhone 和安卓版本。

### 简单说

- Lantern 没有自己的服务器，不收集使用数据，没有广告、统计或跟踪代码。
- 你的书、笔记和学习记录存在你的设备上；打开同步后，存进你自己的 iCloud 或网盘。
- 只有用到下面这些功能时，相关内容才会离开设备：查词（有道）、朗读（有道、微软）、AI（你自己接入的服务）、同步（你的 iCloud 或网盘）、检查更新和下载（GitHub）。每一项都写了怎么关。
- 联网时，对方都会看到你的网络地址（IP），这是联网本身决定的。

### 存在设备上的

书和封面、阅读进度、划线和批注、书签、生词本和复习记录、查词历史、讨论、阅读记录、设置。日志也只写在本机，不会自动发给任何人。

API 密钥和登录令牌单独存在本机的另一个文件里，不和书库放在一起，也不进书库同步。在电脑上，这个文件没有另外加密，以你的系统账户运行的程序都能读到，所以请给电脑设好登录密码，并打开磁盘加密（Mac 的 FileVault，Windows 的 BitLocker 或「设备加密」）。在手机上，它在 Lantern 自己的应用沙盒里。

### 查词：有道词典

点一个词时，Lantern 把这个词或词组（不带所在的句子）发给有道词典（dict.youdao.com）查释义。生词本等别的地方要用一个词的释义时，也会这样向有道查。同一个词，应用每次运行只查一次。

- 少发：在「设置 › 学习 › 查词」下载离线词典（ECDICT，从 GitHub 下载）或导入自己的 .mdx 词典，再把「查词顺序」改成「先查离线词典」，离线词典里有的词就不再发给有道。
- 点词时不查：关掉同一页的「单击查词」。

### 朗读

「发音来源」默认是「自动」：单词和词组先用有道词典的真人录音（把这个词发给有道），有道没有录音时，用微软 Edge 的神经语音；整句整段用 Edge 语音（把要读的文字发给微软）。Edge 语音不是微软正式开放的接口。都失败时，用本机的系统语音。

- 选「自定义 TTS 服务」，要读的文字发给你填的那个服务。
- 选「系统语音」，完全在本机，什么都不发。
- 在「设置 › AI › 语音」的「发音来源」里改。

### AI：你自己接入的服务

Lantern 自己不提供 AI。你在「设置 › AI」里接入的服务（例如 DeepSeek、OpenAI、Anthropic，你选的中转服务，或者本机或局域网里的模型）会收到下面这些内容。请求从你的设备直接发过去，不经过 Lantern 的服务器。对方怎么保存和使用，按它自己的隐私政策和条款；用中转服务时，内容会先经过中转方。还没接入服务时，什么都不发。

你主动用的时候（解释、讨论、查词卡里由 AI 写的部分）：

- 你选中的词或句子，它所在的句子或段落，以及书名、作者和章节；
- 你的问题和这场讨论之前的对话；讨论一本书时，还有从书里找出来的相关段落；
- 你的英语水平，以及「用户画像」里的内容。画像在「设置 › AI › 用户画像」查看、修改或关掉。

在后台自动发的（接入服务后默认开着）：

- 打开一章时，这一章的文字，用来做难词预注、难句译文、中文书换英文词。在「设置 › 阅读 › 阅读辅助」关。
- 为讨论做的准备：「正文代词定位」「人名别名定位」和书的概览，会发书的段落。前两项在「设置 › 高级 › 自动分析」关；书的概览在「设置 › AI › 对话模型」的「自动写书的概览」关。
- 学习方面的整理：「用户画像更新」和「追问倾向梳理」会发你查过的词、问过的问题和相关句子；「整本书回顾」只发阅读时长、进度这类统计，不发书的内容、划线和批注；「单词回顾整理」默认关着，打开后只发词和它们的出处。都在「设置 › 高级 › 自动分析」关。
- 在「设置 › 高级 › 搜索模型」里接了服务的话，书分段后的文字会发给它，用来在讨论时找相关段落。
- 每天一次（测试连接通过后也会），问服务现在有哪些模型，不带任何内容，用来在你用的模型下线前提醒你。停用这个服务就不再问。

用 OpenAI 账户登录（OAuth）时，登录在 OpenAI 的网页上完成，Lantern 只保存它给的登录令牌。

### 同步：你自己的 iCloud 或网盘

书库同步默认关着，在「设置 › 书库与同步」里打开。Lantern 没有服务器，同步只经过你选的地方：

- iCloud（Mac、iPhone）：存在你 iCloud 云盘里的 Lantern 文件夹，由 Apple 按你的 Apple 账户保管。
- 网盘（Mac、Windows、iPhone、安卓）：任何支持 WebDAV 的网盘，例如坚果云，存在你网盘账户的 Lantern 文件夹里。网盘的账号和密码只存在这台设备上。

同步的内容：书和封面、阅读进度、划线和批注、书签、生词本和复习记录、正文里「查过」的标记、讨论、书的概览和译文、书架分组、你添加的字体，以及一部分设置。查词历史本身、检索用的索引和日志只留在本机。

Lantern 不另外加密书库文件：iCloud 里的文件由 Apple 保管，网盘的运营方能看到你网盘里的文件。密钥是例外，见下一节。

关掉同步时，Lantern 先把书复制回这台设备；iCloud 或网盘里的文件会原样保留，不要了请自己到 iCloud 云盘或网盘里删掉。

### AI 服务和密钥的同步

默认开着：你的 AI 服务设置连同 API 密钥，在你自己的设备之间端到端加密同步，只有你的设备能解开。自定义朗读服务和搜索模型的设置和密钥也一样。

- 苹果设备之间经过 iCloud 钥匙串，由 Apple 加密和传送，要打开 iCloud 钥匙串。
- Windows、安卓，以及同时打开了网盘同步的苹果设备之间经过你的网盘：上传前，先用只存在你设备上的同步密钥加密（AES-256-GCM）。这把同步密钥从不上传，靠你自己抄写配对码带到另一台设备；网盘里只有加密后的数据。
- OpenAI 账户的登录令牌从不同步。
- 关掉：「设置 › AI › 对话模型」里的「在我的设备间同步 AI 服务」。

### 检查更新和下载

- Mac 和 Windows 版启动时会去 GitHub 看有没有新版本，只取一个说明最新版本的小文件，不带你的书和学习数据；你点了更新，安装包才从 GitHub 下载。安卓版同样会检查，有新版本时给出下载链接。在「设置 › 通用」关掉「自动检查更新」。iPhone 版通过 TestFlight 或 App Store 更新，Lantern 自己不检查。
- 离线词典和扫描件 OCR 的组件，都是你点了下载才从 GitHub 下载。

### 其他

- 找书的网站只是在浏览器里打开，Lantern 不往那些网站发你的数据。
- MCP：只有你在「设置 › 高级 › MCP」把 Lantern 接到某个 AI 客户端（例如 Claude Code、Codex）之后，那个客户端才能读你的书库，再按它自己的规则发给它的 AI 服务。
- 通过 TestFlight 测试时，Apple 会按 TestFlight 自己的规则，把崩溃报告、你主动提交的反馈等测试信息交给开发者。

### 删除数据

- 书、划线、批注、书签、生词和讨论都能在应用里删掉。打开同步时，删除也会同步到你的其他设备。
- 「设置 › 通用」里的「重置全部数据」会删掉这台设备上的书、笔记、生词、讨论、设置和密钥。iCloud 和网盘里的文件不受影响，不要了请自己删掉。

### 联系

在 GitHub 上提 issue：[OA-Creation/lantern](https://github.com/OA-Creation/lantern/issues)。Lantern 由 Quill 改来，Quill 原来的维护者不为 Lantern 提供支持。

数据的去向有变化时，这份政策会一起改，并更新上面的日期。

## English

Last updated: December 6, 2026. Covers Lantern on Mac, Windows, iPhone and Android.

### In short

- Lantern has no servers of its own. It collects no usage data and has no ads, analytics or tracking code.
- Your books, notes and learning records stay on your devices. With sync on, they go to your own iCloud or cloud drive.
- Something leaves your device only when you use one of the features below: lookup (Youdao), read-aloud (Youdao, Microsoft), AI (a service you connect yourself), sync (your iCloud or cloud drive), and update checks and downloads (GitHub). Each section says how to turn it off.
- Any service you connect to sees your network (IP) address; that is how the internet works.

### What stays on your device

Books and covers, reading progress, highlights and notes, bookmarks, your vocabulary and review history, lookup history, discussions, reading history and settings. Logs are written on the device only and are never sent anywhere on their own.

API keys and sign-in tokens are kept in a separate file on the device, apart from the library, and never go into library sync. On a computer that file is not encrypted on its own: any program running under your user account can read it, so protect your account with a password and turn on disk encryption (FileVault on a Mac; BitLocker or Device encryption on Windows). On a phone it lives in Lantern's own app sandbox.

### Lookup: Youdao dictionary

When you click or tap a word, Lantern sends that word or phrase (not the sentence around it) to the Youdao dictionary (dict.youdao.com) for its definition. Other places that need a word's definition, such as your vocabulary, ask Youdao the same way. Each word is asked once per app run.

- To send less: in Settings › Learning › Lookup, download the offline dictionary (ECDICT, from GitHub) or import your own .mdx dictionary, then set Lookup order to Offline dictionaries first; words they have are no longer sent to Youdao.
- To stop lookups on click: turn off Click to look up on the same page.

### Read-aloud

Voice source is Automatic by default: words and phrases first use Youdao's human recordings (the word is sent to Youdao), falling back to Microsoft Edge's neural voices when Youdao has none; sentences and passages use Edge voices (the text being read is sent to Microsoft). The Edge voice service is not an official public Microsoft API. If both fail, your system's own voices are used.

- With a custom TTS service, the text is sent to the service you entered.
- With system voices, everything stays on the device.
- Change it under Voice source in Settings › AI › Speech.

### AI: services you connect yourself

Lantern does not provide AI itself. A service you connect in Settings › AI (for example DeepSeek, OpenAI, Anthropic, a relay service of your choice, or a model on your own computer or network) receives what is listed below. Requests go straight from your device to that service, not through any server of Lantern's. How it stores and uses them is up to its own privacy policy and terms; a relay service sees the content on its way through. Until you connect a service, nothing is sent.

When you use it (explanations, discussions, the AI-written parts of the lookup card):

- the word or sentence you selected, the sentence or paragraph around it, and the book's title, author and chapter;
- your question and the earlier messages in that discussion; when you discuss a book, passages from it that relate to your question;
- your English level and what is in Your profile, which you can view, edit or turn off in Settings › AI › Your profile.

In the background (on by default once a service is connected):

- When you open a chapter, its text, for difficult-word glosses, sentence translations and English words woven into Chinese books. Turn these off in Settings › Reading › Reading aids.
- Preparing a book for discussion — Passage locators, Person aliases and the book overview — sends passages of the book. Turn off the first two in Settings › Advanced › Automatic analysis, and the overview with Prepare book overview automatically in Settings › AI › Chat models.
- Learning upkeep: User profile updates and Follow-up question patterns send the words you looked up, the questions you asked and the sentences they were about; Whole-book review sends only figures such as reading time and progress, never the book's text, your highlights or notes; Vocabulary review groups is off by default and, when on, sends only words and where they came from. Turn any of them off in Settings › Advanced › Automatic analysis.
- If you connect a service in Settings › Advanced › Search Model, the book's text, cut into passages, is sent to it so discussions can find the relevant passages.
- Once a day (and after a connection test passes), a request for the list of models the service offers, carrying no content, so you hear before the model you use is retired. Turn the service off and it is no longer asked.

When you sign in with an OpenAI account (OAuth), the sign-in happens on OpenAI's own page; Lantern keeps only the token it receives.

### Sync: your own iCloud or cloud drive

Library sync is off by default; turn it on in Settings › Library & Sync. Lantern has no servers, so sync goes only through the place you choose:

- iCloud (Mac, iPhone): a Lantern folder in your iCloud Drive, kept by Apple under your Apple Account.
- Cloud drive (Mac, Windows, iPhone, Android): any WebDAV drive, such as Nutstore (坚果云), in a Lantern folder in your account. The drive's user name and password are stored on this device only.

What syncs: books and covers, reading progress, highlights and notes, bookmarks, your vocabulary and review history, the "looked up" marks in the text, discussions, book overviews and translations, shelves, fonts you added, and some settings. Lookup history itself, search indexes and logs stay on the device.

Lantern does not add its own encryption to library files: files in iCloud are kept by Apple, and whoever runs your cloud drive can see the files in it. Keys are the exception; see the next section.

When you turn sync off, Lantern first copies your books back to this device. The files in iCloud or on the drive are left as they are; delete them there yourself if you no longer want them.

### Syncing AI services and keys

On by default: your AI service settings, with their API keys, sync end to end encrypted between your own devices, and only your devices can open them. The custom read-aloud service and the search model, with their keys, sync the same way.

- Between Apple devices through iCloud Keychain, which Apple encrypts and carries; iCloud Keychain must be on.
- Between Windows, Android, and Apple devices that also use cloud drive sync, through your cloud drive: everything is encrypted before upload (AES-256-GCM) with a sync key that exists only on your devices. That key is never uploaded; you carry it to another device yourself as a pairing code. The drive holds only encrypted data.
- OpenAI sign-in tokens never sync.
- To turn it off: Sync AI services across my devices, in Settings › AI › Chat models.

### Update checks and downloads

- On Mac and Windows, Lantern checks GitHub for a new version at startup, fetching one small file that names the latest version and sending none of your books or learning data; an update downloads from GitHub only when you choose to install it. The Android version checks the same way and offers a download link. Turn off Check for updates automatically in Settings › General. The iPhone version updates through TestFlight or the App Store; Lantern itself does not check.
- The offline dictionary and the scanned-PDF OCR component download from GitHub only when you choose to download them.

### Other

- Book sources open in your browser; Lantern sends them none of your data.
- MCP: only after you connect Lantern to an AI client (such as Claude Code or Codex) in Settings › Advanced › MCP can that client read your library, and it then sends what it reads to its own AI service under its own rules.
- When you test through TestFlight, Apple shares testing information such as crash reports and the feedback you choose to send with the developer, under TestFlight's own terms.

### Deleting your data

- Books, highlights, notes, bookmarks, saved words and discussions can each be deleted in the app. With sync on, deletions reach your other devices too.
- Reset all data, in Settings › General, deletes this device's books, notes, saved words, discussions, settings and keys. Files in iCloud or on your cloud drive are not touched; delete them there if you no longer want them.

### Contact

Open an issue on GitHub at [OA-Creation/lantern](https://github.com/OA-Creation/lantern/issues). Lantern began as a fork of Quill; Quill's original maintainers do not support Lantern.

When where your data goes changes, this policy changes with it, and the date above is updated.
