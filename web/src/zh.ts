/**
 * Chinese for the sentences the server sends (risks, notes, errors, audit facts). The server writes
 * English for the CLI, agents and MCP clients too. `test/v61-zh.test.ts` fails when one is missing.
 *
 * `{}` stands for a name or number, `{*}` for text that is translated itself, `{,}` for a list of
 * such texts, `{;}` for one joined by semicolons. `$1`, `$2`… put them into the Chinese sentence.
 */
const TEXT: Array<[en: string, zh: string]> = [
  // Words that fill the gaps.
  ['policy', '桶策略'],
  ['cors', 'CORS 规则'],
  ['lifecycle', '生命周期规则'],
  ['publicAccessBlock', '公共访问阻止'],
  ['encryption', '默认加密'],
  ['referer', '防盗链'],
  ['acl', 'ACL'],
  ['ownership', '对象归属'],
  ['versioning', '版本控制'],
  ['versions', '历史版本'],
  ['multiparts', '未完成的分片上传'],
  ['objects', '对象列表'],
  ['applied', '已执行'],
  ['applying', '执行中'],
  ['partial', '部分完成'],
  ['failed', '失败'],
  ['Failed', '失败'],
  ['conflict', '有冲突'],
  ['rejected', '已拒绝'],
  ['expired', '已过期'],
  ['interrupted', '已中断'],

  // What happened since the person last looked.
  ['Anyone can read something in this bucket now.', '现在任何人都能读到这个桶里的部分内容。'],
  ['The lifecycle rule "{}" is gone or turned off.', '生命周期规则 "$1" 被删除或停用了。'],
  ['The lifecycle rules were changed.', '生命周期规则被改过。'],
  ['The bucket policy was changed.', '桶策略被改过。'],
  ['The bucket ACL was changed.', '桶 ACL 被改过。'],
  ['Block Public Access was changed.', '公共访问阻止的设置被改过。'],
  ['The default encryption was changed.', '默认加密被改过。'],
  ['The referer restriction was changed.', '防盗链设置被改过。'],
  [
    'The new policy would let anyone in, but Block Public Access stops it.',
    '新的桶策略允许任何人访问，但被公共访问阻止拦下了。',
  ],
  [
    'Versioning is off now, so what is overwritten or deleted cannot be restored.',
    '版本控制已关闭，之后被覆盖或删除的内容无法恢复。',
  ],
  ['This bucket is new.', '这是新出现的桶。'],
  ['This bucket is not in the list of buckets any more.', '桶列表里已经没有这个桶。'],
  ['It held {}.', '它原来有 $1。'],
  ['It grew from {} to {} since {}.', '自 $3 以来，容量从 $1 涨到 $2。'],
  ['It shrank from {} to {} since {}.', '自 $3 以来，容量从 $1 降到 $2。'],
  [
    'The rule made here on {} was to delete {}, but the size went from {} to {}.',
    '$1 在这里加的规则预计删除 $2，但容量从 $3 变为 $4。',
  ],
  [
    'The bucket keeps old versions, so what is deleted still takes space until those go too.',
    '这个桶保留历史版本，删除后的内容仍占空间，要等历史版本也清理掉。',
  ],
  ['A change made here on {} can be why.', '可能是 $1 在这里做的修改造成的。'],
  ['ACLs count in this bucket again.', '这个桶的 ACL 重新生效了。'],
  [
    'An earlier step already changes the {*} of "{}". Put it back first.',
    '前面的步骤已经在改 "$2" 的$1。请把“改回去”放在最前面。',
  ],
  ['New data can hide it.', '也可能是新写入的数据抵消了。'],
  ['It is not known how the {*} was before.', '不知道$1以前是什么样的。'],
  [
    'This is how it was on {}, before it was changed elsewhere.',
    '这是 $1 时的设置，之后在别处被改过。',
  ],
  ['Put back {*} in {}', '把 $2 的$1改回去'],

  [
    'This connection has no server address. Enter it in the connection settings.',
    '这个连接没有填服务器地址。请在连接设置里填写。',
  ],
  [
    'Enter the address of the server, for example http://127.0.0.1:9000.',
    '请填写服务器地址，例如 http://127.0.0.1:9000。',
  ],
  ['{} does not answer.', '$1 没有响应。'],
  ['{} sent and took nothing for {} seconds.', '$1 已有 $2 秒没有收发任何数据。'],
  [
    '{} serves only the bucket "{}". Connect without an address, or with the domain of the other bucket, to use others.',
    '$1 只对应存储桶 "$2"。要用别的桶，请新建一个不填地址的连接，或填那个桶自己的域名。',
  ],
  [
    'This address is no address of OSS itself, so it must be a domain that is bound to one bucket. Enter the name of that bucket as the default bucket.',
    '这不是 OSS 自己的地址，所以应当是绑定到某个桶的自定义域名。请把那个桶的名称填为默认存储桶。',
  ],
  [
    'Alibaba Cloud does not let this account read or write objects in mainland China over the public address of OSS. This is so for accounts that started to use OSS after 20 March 2025. Bind a domain of your own to the bucket in the OSS console. Then enter that domain as the address of the connection, and the bucket as its default bucket. A domain that begins with "oss" is taken for an address of OSS itself.',
    '阿里云不允许这个账号通过 OSS 的公网默认域名读写中国内地的对象，2025 年 3 月 20 日之后开通 OSS 的账号都是这样。请在 OSS 控制台给这个桶绑定你自己的域名，然后把该域名填为连接地址，把这个桶填为默认存储桶。以“oss”开头的域名会被当作 OSS 自己的地址。',
  ],
  [
    'This connection uses the AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY of the environment, and they are not set now.',
    '这个连接使用环境变量 AWS_ACCESS_KEY_ID 和 AWS_SECRET_ACCESS_KEY，但它们现在没有设置。',
  ],
  [
    'The AWS profile "{}" on this computer gives no credentials now. If it signs in with SSO, run "aws sso login --profile {}".',
    '本机的 AWS 配置 "$1" 现在拿不到凭证。如果它用 SSO 登录，请运行 "aws sso login --profile $2"。',
  ],
  [
    'Block Public Access of the AWS account protects this bucket',
    'AWS 账号级的公共访问阻止保护着这个桶',
  ],
  [
    'The bucket does not have all four protections itself, but those of the account apply to it. It could become public if they are turned off for the account.',
    '桶本身没有把四项保护全部打开，但账号级的设置对它同样生效。如果账号级设置被关闭，这个桶就可能变成公开。',
  ],
  [
    'Nothing to do while the setting of the account stays on.',
    '只要账号级设置保持开启，就不需要处理。',
  ],
  [
    'Policy statement {} allows everyone, but it has no effect',
    '策略语句 $1 允许所有人访问，但目前不生效',
  ],
  [
    'Block Public Access keeps everyone outside this account out. The statement would work again if that is turned off.',
    'AWS 账号级的公共访问阻止把账号以外的人都挡住了。如果它被关闭，这条语句会重新生效。',
  ],
  [
    'Remove the statement if nobody outside the account needs it.',
    '如果账号以外没有人需要它，请删除这条语句。',
  ],
  [
    'This server said that it has no keys to encrypt with. Set up a KMS for the server first.',
    '这台服务器表示没有可用的加密密钥。请先为服务器配置 KMS。',
  ],

  // Parts of a plan, and what a lifecycle rule would do. Before the sentences they contain.
  ['Left out for "{}": {*}', '"$1" 有一步已略过：$2'],
  ['Step {}, {}: {*}', '第 $1 步（$2）：$3'],
  ['Step {}: {*}', '第 $1 步：$2'],
  ['Steps {}: {*}', '第 $1 步：$2'],
  ['Step {} must be an object', '第 $1 步的格式不对'],
  ['Stopped at step {}: {*}', '停在第 $1 步：$2'],
  ['Undo: {*}', '撤销：$1'],
  ['{} changes', '$1 个变更'],
  ['Not undone: {}. {*}', '没有撤销：$1。$2'],
  ['{*} This covers the whole bucket.', '$1这会影响整个桶。'],
  ['{*} moves objects to {} after {} days: {;}.', '$1 会在 $3 天后把对象转为 $2：$4。'],
  ['{*} moves objects to {}: {;}.', '$1 会把对象转为 $2：$3。'],
  [
    '{*} deletes objects {} days after moving them to {}, but {} days are billed.',
    '$1 在对象转为 $3 的 $2 天后就删除它们，但至少按 $4 天计费。',
  ],
  ['{*} applies to at least {} object{} {*} ({*}).', '$1 至少影响$4的 $2 个对象（$5）。'],
  [
    '{*} applies to at most {} object{} {*} ({*}, old versions included).',
    '$1 最多影响$4的 $2 个对象（$5，含旧版本）。',
  ],
  ['{*} applies to {} object{} {*} ({*}).', '$1 影响$4的 $2 个对象（$5）。'],
  [
    '{*}: nothing in the bucket starts with "{}" now. Check the prefix for a typo.',
    '$1：现在桶里没有以 "$2" 开头的对象，请检查前缀是否写错。',
  ],
  [
    '{*}: the prefix "{}" is plain text, not a folder. It matches {*}. End it with "/" to match one folder only.',
    '$1：前缀 "$2" 是普通文字，不是目录，它会匹配 $3。如果只想匹配一个目录，请以 "/" 结尾。',
  ],
  ['{*}: what it applies to could not be checked: {*}', '$1：没能查出它会影响哪些对象：$2'],
  ['Rule "{}"', '规则 "$1"'],
  ['{*} before its tag filter', '$1、还没按标签筛选'],
  ['in the whole bucket', '整个桶里'],
  ['listed now', '刚刚列出'],
  ['one-time request fee of at most {} ({*})', '一次性请求费最多 $1（$2）'],
  ['request fee {*}, so at least {} if all of them move', '请求费为$1，如果全部转换至少 $2'],
  ['request fee {*}', '请求费为$1'],
  ['{} per 1,000 objects, an unverified estimate', '每 1,000 个对象 $1（估算，未核实）'],
  ['{} per 1,000 objects', '每 1,000 个对象 $1'],
  ['the total is not known', '总费用未知'],
  ['This download is no longer there. Start it again.', '这个下载已经失效，请重新开始。'],
  [
    'This server has no key service (KMS), so it cannot encrypt by default.',
    '这台服务器没有密钥服务（KMS），不能默认加密。',
  ],
  ['its request fee is not known here', '这里不知道它的请求费'],
  ['every object is billed for at least {} days', '每个对象至少按 $1 天计费'],
  ['objects under {} KiB are billed as that size', '不足 $1 KiB 的对象按这个大小计费'],
  ['{} KiB of metadata is added to each', '每个对象多出 $1 KiB 元数据'],
  ['objects must be restored before they can be read', '读取前必须先恢复'],

  // Risks
  ['The new policy lets anyone access this bucket.', '新策略允许任何人访问这个桶。'],
  [
    '{} Deny statement(s) are removed or changed, which can widen access.',
    '有 $1 条拒绝 (Deny) 语句被移除或修改，访问范围可能变大。',
  ],
  [
    'A new Deny statement could stop you from managing this bucket. On AWS, only the root user of the account can then repair the policy.',
    '新的拒绝 (Deny) 语句可能让你自己也无法管理这个桶。在 AWS 上，之后只有账号的根用户能修复策略。',
  ],
  ['Public access protection is turned off: {}.', '以下公共访问保护会被关闭：$1。'],
  [
    'A CORS rule with a wildcard origin lets pages from many or all websites use this bucket.',
    '来源带通配符的 CORS 规则，会让很多网站（甚至所有网站）的网页都能使用这个桶。',
  ],
  ['objects {*} expire after {} days', '$1的对象在 $2 天后自动删除'],
  ['old versions {*} are deleted after {} days', '$1的旧版本在 $2 天后自动删除'],
  ['objects or versions {*} are deleted automatically', '$1的对象或旧版本会被自动删除'],
  ['in the WHOLE bucket', '整个桶里'],
  ['under "{}"', '"$1" 下'],
  ['The referer restriction becomes looser or is removed.', '防盗链限制会放宽或被移除。'],
  ['Default encryption is removed for new objects.', '新对象将不再默认加密。'],
  [
    '{} item(s) are deleted permanently. This cannot be undone.',
    '永久删除 $1 个对象或版本，无法撤销。',
  ],
  [
    '{} object(s) are deleted. The bucket keeps versions, so this can be undone.',
    '删除 $1 个对象。这个桶保留历史版本，所以可以撤销。',
  ],
  [
    '{} unfinished upload(s) and their stored parts are discarded.',
    '丢弃 $1 个未完成的上传，以及已经存下的分片。',
  ],
  [
    '{} existing object(s) are replaced and the bucket keeps no old versions.',
    '覆盖 $1 个现有对象，而且这个桶不保留旧版本。',
  ],
  ['Anyone with this link can upload to this key.', '拿到这个链接的人都可以上传内容到这个位置。'],

  // Notes on a change
  ['{} key(s) do not exist and are left out: {}', '有 $1 个对象不存在，已略过：$2'],
  ['"{}" {*}, so it is left out.', '"$1" $2，已略过。'],
  ['is not deleted', '没有被删除'],
  ['was changed and deleted again since', '之后又被改动并再次删除'],
  ['has no older version left to restore', '没有可以恢复的旧版本'],
  [
    '{} upload{} started within {} hours (or of unknown age) are kept.',
    '保留 $1 个在 $3 小时内开始（或开始时间未知）的上传。',
  ],
  ['There are more; this change covers the first {}.', '还有更多，这次只处理前 $1 个。'],
  ['The copies are stored as {}.', '拷贝后的存储类型是 $1。'],
  [
    'PARTIAL: this copies the first {} objects that differ. Run it again afterwards for the rest.',
    '只是一部分：这次拷贝前 $1 个有差异的对象。完成后再运行一次，处理剩下的。',
  ],
  [
    '{} of the up-to-date objects were compared by size and date only, because their checksums cannot be compared.',
    '在判定为已是最新的对象中，有 $1 个只比较了大小和日期，因为它们的校验值无法比较。',
  ],
  [
    '{} new, {} replaced, {} already up to date. Nothing is deleted at the destination.',
    '新增 $1 个，覆盖 $2 个，已是最新 $3 个。不会删除目标位置的任何内容。',
  ],
  [
    'The bucket keeps versions, so the old copies stay and are billed too.',
    '这个桶保留历史版本，所以旧的副本还在，也会继续计费。',
  ],
  [
    'Anyone who has the link can use it until it expires. It cannot be listed or revoked here.',
    '在过期之前，拿到链接的人都可以使用。这里无法列出或撤回已生成的链接。',
  ],

  // Why a change cannot be made
  [
    'At least one object key is required, and keys cannot be empty.',
    '至少要有一个对象，对象名不能为空。',
  ],
  [
    '{} objects is more than one change can hold ({}). Split it, or use a lifecycle rule for a whole folder.',
    '$1 个对象超过了一次变更的上限（$2 个）。请分几次做，或对整个前缀使用同步。',
  ],
  ['None of these objects exist.', '这些对象都不存在。'],
  ['The {*} already has exactly these settings.', '$1已经是这些设置了。'],
  [
    'A lifecycle rule "{}" already exists. Edit it instead.',
    '生命周期规则 "$1" 已经存在，请直接修改它。',
  ],
  ['The bucket policy has no public statement to remove.', '桶策略里没有需要移除的公开语句。'],
  ['Default encryption is already on.', '默认加密已经打开。'],
  ['corsRule is required for add_cors_rule.', '缺少要添加的 CORS 规则。'],
  [
    'A bucket named "{}" already exists. Bucket names are shared with other accounts, so it may not be yours.',
    '名为 "$1" 的桶已经存在。桶名在所有账号之间共用，所以它不一定是你的。',
  ],
  ['{} connections cannot change {*} here.', '$1 连接不支持在这里修改$2。'],
  [
    'The {*} of "{}" changed after you read it. Reload it and make your change again.',
    '"$2" 的$1在你打开之后被改过。请重新加载，再做修改。',
  ],
  ['At most {} versions.', '一次最多 $1 个版本。'],
  ['Nothing to restore.', '没有可以恢复的对象。'],
  ['No unfinished upload is older than {} hours. {*}', '没有超过 $1 小时的未完成上传。$2'],
  ['No unfinished upload is older than {} hours.', '没有超过 $1 小时的未完成上传。'],
  ['Source and destination are the same.', '来源和目标相同。'],
  ['Source and destination overlap.', '来源和目标有重叠。'],
  [
    'The {} prefix holds more than {} objects, which is too many to compare. Use a narrower prefix.',
    '来源或目标前缀下的对象超过 $2 个，太多而无法比较。请换一个更小的前缀。',
  ],
  ['No objects under "{}".', '"$1" 下没有对象。'],
  ['All {} listed objects are already up to date. {*}', '全部 $1 个对象都已是最新。$2'],
  ['All {} listed objects are already up to date.', '全部 $1 个对象都已是最新。'],
  ['storageClass is required.', '请选择存储类型。'],
  ['These objects are already {}.', '这些对象已经是 $1 了。'],
  [
    'The current tags of "{}" could not be read, and writing tags replaces all of them.',
    '读不到 "$1" 现在的标签，而写入会替换全部标签，所以没有修改。',
  ],
  ['The tags of "{}" changed after you read them.', '"$1" 的标签在你打开之后被改过。'],
  ['The tags are already set.', '标签已经是这样了。'],
  [
    'A folder name must end with "/", and cannot contain empty, "." or ".." parts, backslashes or control characters.',
    '目录名必须以 "/" 结尾，不能有空的、"." 或 ".." 层级，也不能有反斜杠或控制字符。',
  ],
  ['Folder "{}" already exists.', '目录 "$1" 已经存在。'],
  [
    'A bucket name is 3-63 lowercase letters, digits, hyphens or dots, starting and ending with a letter or digit.',
    '桶名是 3 到 63 个小写字母、数字、连字符或点，开头和结尾必须是字母或数字。',
  ],
  ['{} connections cannot create buckets here.', '$1 连接不支持在这里新建存储桶。'],
  ['A link can last from 60 seconds to 7 days.', '链接的有效期必须在 60 秒到 7 天之间。'],
  ['"{}" does not exist.', '"$1" 不存在。'],
  ['An object key is required.', '请填写对象名。'],
  ['"{}" was changed by someone else after you opened it.', '"$1" 在你打开之后被别人改过。'],
  ['"{}" was deleted after you opened it.', '"$1" 在你打开之后被删除了。'],
  [
    'The tags of "{}" could not be read, so saving would drop them.',
    '读不到 "$1" 的标签，保存会丢掉它们，所以没有保存。',
  ],
  [
    'The current {*} of "{}" could not be read, so it cannot be changed safely: it may contain settings that would be lost.',
    '读不到 "$2" 现在的$1，直接修改可能会丢掉已有设置，所以没有修改。',
  ],
  ['Invalid {*}: {}: {}', '$1格式不对：$2：$3'],
  ['Invalid change: {}: {}', '变更内容不对：$1：$2'],
  ['Duplicate lifecycle rule ID "{}".', '生命周期规则 ID "$1" 重复了。'],
  [
    'Lifecycle rule "{}" has settings that cannot be edited here {}',
    '生命周期规则 "$1" 含有这里不能编辑的设置（标签、日期、版本数量或服务商特有字段），修改会丢掉它们。请到服务商控制台编辑，或先删掉它再新建一条。',
  ],
  [
    'Lifecycle rule "{}" differs from its original definition. Edit "raw", or drop it to build the rule from its fields.',
    '生命周期规则 "$1" 和它的原始定义不一致。请修改 "raw"，或删掉 "raw" 只用其他字段。',
  ],
  [
    'The lifecycle rules of "{}" use settings this version does not know ({}). Writing would delete them, so nothing was written.',
    '"$1" 的生命周期规则里有这个版本不认识的设置（$2）。写入会删掉它们，所以没有写入。',
  ],

  // Outcome of a change
  [
    'It changed after this was proposed, so it was left alone.',
    '它在提议之后被改过，所以没有动它。',
  ],
  ['{*} It is unknown whether it was written.', '$1 不确定是否已写入。'],
  ['{*} It is unknown whether it took effect.', '$1 不确定是否已生效。'],
  [
    '{*} The object is now different from before, but it is unknown whether this change did that. Check it.',
    '$1 对象现在和之前不同，但不确定是不是这次变更造成的，请检查。',
  ],
  ['Access denied: {*}', '没有权限：$1'],
  [
    'The access settings (ACL) of some objects could not be read. If they had their own, those are now reset.',
    '有些对象的访问权限 (ACL) 读不到。如果它们有单独的设置，现在已被重置。',
  ],
  [
    "It grants access to specific accounts, which rewriting it would remove. Use the provider's own tool.",
    '它授权给了特定账号，重写会丢掉这些授权，所以没有动它。请用服务商自己的工具。',
  ],
  [
    'The {*} of "{}" changed after this was proposed. Nothing was written; propose it again.',
    '"$2" 的$1在提议之后被改过。没有写入任何内容，请重新提议。',
  ],
  [
    'The write was accepted, but reading it back shows something different. Check it.',
    '写入已被接受，但回读的内容不一样，请检查。',
  ],
  [
    'The write was accepted, but it could not be read back to confirm.',
    '写入已被接受，但没能回读确认。',
  ],
  [
    'The delete markers were removed, but the object is still not visible.',
    '删除标记已移除，但对象仍然看不到。',
  ],
  ['This change needs the object content.', '这个变更需要文件内容。'],
  ['The upload is larger than the limit of {} bytes.', '上传的内容超过了 $1 字节的上限。'],
  [
    'The upload is larger than the limit of {} MiB. Set SAGENT_MAX_UPLOAD_BYTES to raise it.',
    '上传的内容超过了 $1 MiB 的上限。可以用 SAGENT_MAX_UPLOAD_BYTES 调高。',
  ],
  [
    'The current tags could not be read, so saving would drop them.',
    '读不到现在的标签，保存会丢掉它们，所以没有保存。',
  ],
  ['Uploaded, but it could not be read back to confirm.', '已上传，但没能回读确认。'],
  [
    'The uploaded object does not have the expected size. Check it.',
    '上传后的对象大小不对，请检查。',
  ],
  [
    'The source object changed or was deleted after this was proposed.',
    '来源对象在提议之后被修改或删除了。',
  ],
  ['{}: tags could not be read and were not copied.', '$1：读不到标签，所以没有拷贝标签。'],
  ['The tags of "{}" changed after this was proposed.', '"$1" 的标签在提议之后被改过。'],
  [
    'The connection "{}" was edited and now points to a different account or endpoint than this change was made for. Nothing was written.',
    '连接 "$1" 被修改过，现在指向另一个账号或地址，和这个变更当初针对的不同。没有写入任何内容。',
  ],
  ['A bucket is required.', '请选择存储桶。'],
  ['Change "{}" not found.', '找不到变更 "$1"。'],
  ['This change needs a person to confirm it.', '这个变更需要人来确认。'],
  [
    'The result ({*}, {} of {} written) could not be saved: {*}',
    '执行结果（$1，写入 $2/$3）没能保存：$4',
  ],
  ['This change cannot be undone: {*}', '这个变更不能撤销：$1'],
  ['It was not applied.', '它没有执行过。'],
  ['It has already been undone.', '它已经撤销过了。'],
  [
    'Reading it back did not show what was written, so undoing could discard something else.',
    '回读的内容和写入的不一致，撤销可能会丢掉别人的修改。',
  ],
  ['The objects were deleted permanently.', '这些对象已被永久删除。'],
  ['This kind of change has no automatic undo.', '这类变更不支持自动撤销。'],
  [
    'The {*} of "{}" was changed again after this. Undoing would discard that, so edit it by hand.',
    '"$2" 的$1在这之后又被改过，撤销会丢掉那次修改。请手动编辑。',
  ],
  [
    'was proposed more than 24 hours ago; propose it again against the current state',
    '是 24 小时前提议的，请按现在的状态重新提议',
  ],
  ['is already being applied', '正在执行'],
  ['was interrupted; check the target, then propose it again', '中断了。请先检查目标，再重新提议'],
  ['is already {*}', '的状态已经是“$1”'],
  [
    'The bucket no longer keeps versions, so this delete could not be undone. Nothing was deleted. Propose it again.',
    '这个桶已经不再保留旧版本，删除后无法撤销，所以没有删除任何东西。请重新提交。',
  ],
  [
    'Source and destination are the same, reached through two connections. Nothing would be copied, and deleting the source afterwards would delete the only copy.',
    '来源和目标是同一个地方，只是用了两个连接。这样复制不会多出一份，之后删除来源就会删掉唯一的一份。',
  ],
  [
    'Column "{}" holds numbers, and {} times "{}" or the like. Those count as empty (NULL).',
    '"$1" 列是数字，其中有 $2 处是 "$3" 这类写法，已按空值（NULL）处理。',
  ],
  ['The server answered with a redirect.', '服务器要求转到别的地址。'],
  ['It no longer exists.', '它已经不存在了。'],
  ['Upload ended early: {} of {} bytes arrived.', '上传提前结束：共 $2 字节，只收到 $1 字节。'],
  ['The upload was interrupted by the sender.', '上传被发送方中断了。'],
  ['Cancelled by user', '已取消'],

  // Storage providers
  [
    'Uploading objects larger than 5 GB to COS is not supported.',
    '不支持向 COS 上传超过 5 GB 的对象。',
  ],
  ['OSS object names cannot start with "/": {}', 'OSS 对象名不能以 "/" 开头：$1'],
  [
    'OSS cannot copy between regions on the server ({} to {}).',
    'OSS 不能在服务端跨地域拷贝（$1 到 $2）。',
  ],

  // AI providers
  [
    'No API key is set for this model. Add one in Settings, or run "sagent setup".',
    '这个模型还没有设置 API key。请在设置里添加，或运行 "sagent setup"。',
  ],
  [
    'No AI model configured yet. Run "sagent setup" (or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY).',
    '还没有配置 AI 模型。请在设置里添加，或运行 "sagent setup"。',
  ],
  [
    '{} API key missing. Run "sagent setup" or set {}.',
    '缺少 $1 的 API key。请运行 "sagent setup"，或设置 $2。',
  ],
  ['Invalid Base URL: "{}".', 'Base URL 格式不对："$1"。'],
  ['Base URL must use http:// or https://.', 'Base URL 必须以 http:// 或 https:// 开头。'],
  [
    'Blocked model endpoint pointing to link-local/metadata host "{}".',
    '模型地址指向本机链路或云主机元数据地址 "$1"，已阻止。',
  ],
  [
    'The AI provider rejected the API key ({}). Update it in Settings, or run "sagent setup".',
    'AI 服务商不接受这个 API key（$1）。请在设置里更新，或运行 "sagent setup"。',
  ],
  [
    'The AI provider does not have this model ({}). Pick another one.',
    'AI 服务商没有这个模型（$1），请换一个。',
  ],
  [
    'The AI provider no longer offers the model "{}". Choose another one in Settings, or run "sagent setup". It offers: {} and {} more',
    'AI 服务商已经不提供模型 "$1"。请在设置里另选一个，或运行 "sagent setup"。现在可用：$2，另有 $3 个',
  ],
  [
    'The AI provider no longer offers the model "{}". Choose another one in Settings, or run "sagent setup". It offers: {}',
    'AI 服务商已经不提供模型 "$1"。请在设置里另选一个，或运行 "sagent setup"。现在可用：$2',
  ],
  [
    "The AI provider's rate limit or quota was reached ({}). Wait, or switch models.",
    '已达到 AI 服务商的速率或额度上限（$1）。请等一会儿，或换一个模型。',
  ],
  [
    'Ollama is not reachable at port 11434. Start it with "ollama serve".',
    '连不上端口 11434 上的 Ollama。请运行 "ollama serve" 启动它。',
  ],
  ['The AI provider returned an error: {}', 'AI 服务商返回了错误：$1'],

  // Buttons that show only an icon
  ['Close', '关闭'],
  ['Close Agent', '关闭 Agent'],
  ['Steer', '补充要求'],
  ['Stop', '停止'],
  ['Send', '发送'],

  // Audit
  [
    'Buckets could not be listed ({*}); only "{}" was checked.',
    '无法列出存储桶（$1），只检查了 "$2"。',
  ],
  [
    'The provider returned no buckets, so nothing was checked.',
    '服务商没有返回任何存储桶，所以什么都没有检查。',
  ],
  ['Only the first {} of {} buckets were checked.', '共 $2 个桶，只检查了前 $1 个。'],
  ['{}: could not be read ({*}).', '$1：无法读取（$2）。'],
  ['{}: not checked: {,}.', '$1：没有检查：$2。'],
  ['Not checked: {,}', '没有检查：$1'],
  [
    'These could not be read, so the checks that need them were skipped.',
    '这些内容读不到，依赖它们的检查已跳过。',
  ],
  ['Bucket could not be read', '无法读取这个桶'],
  ['Nothing was checked: {*}', '什么都没有检查：$1'],
  ['Block Public Access is partly off ({})', '公共访问阻止没有全部打开（$1）'],
  ['Bucket has no Block Public Access configuration', '这个桶没有配置公共访问阻止'],
  [
    '{} of 4 bucket-level protections are off, so a public ACL or policy can take effect.{*}',
    '4 项桶级保护中有 $1 项关闭，公开的 ACL 或策略可以生效。$2',
  ],
  [
    ' Account-level Block Public Access is not visible to this audit; if it is on, it still protects the bucket.',
    '这里看不到账号级别的设置；如果已打开，它仍会保护这个桶。',
  ],
  ['Public access of R2 buckets is not visible to this audit', '看不到 R2 桶是否公开'],
  [
    'The R2 S3 API does not report r2.dev access or public custom domains.',
    'R2 的 S3 接口不返回 r2.dev 访问和公开的自定义域名。',
  ],
  ['Bucket ACL is {}, but it has no effect', '桶 ACL 是 $1，但现在不生效'],
  [
    'Block Public Access makes the provider ignore public ACLs. It would work again if that is turned off.',
    '公共访问阻止让 S3 忽略公开的 ACL。关掉后，这个 ACL 会重新生效。',
  ],
  ['Bucket ACL is {}', '桶 ACL 是 $1'],
  ['The ACL gives access to people outside this account.', '这个 ACL 允许账号以外的人访问。'],
  ['Policy statement {} allows everyone', '策略语句 $1 允许所有人'],
  [
    '{*} is allowed {} and no Condition limits it to a fixed identity, network or narrow IP range.',
    '$1被允许执行 $2，而且没有条件把它限定到固定的身份、网络或较小的 IP 段。',
  ],
  ['A wildcard principal', '任何人'],
  ['Allow with NotPrincipal', '除指定主体以外的所有人 (NotPrincipal)'],
  ['No default server-side encryption', '没有默认服务端加密'],
  ['The bucket has no default encryption rule.', '桶上没有默认加密规则。'],
  ['Uploaders keep ownership of their objects (ObjectWriter)', '对象归上传者所有 (ObjectWriter)'],
  [
    'Objects uploaded by another account without the bucket-owner-full-control ACL belong to that account, and the bucket policy cannot grant access to them.',
    '其他账号上传时如果没有带 bucket-owner-full-control ACL，对象就归对方所有，桶策略无法授权访问它们。',
  ],
  ['CORS lets any website send {}', 'CORS 允许任何网站发送 $1 请求'],
  [
    'Requests still need valid credentials or a signed URL, but any origin may send them.',
    '请求仍然需要有效凭证或签名链接，但任何网站都可以发送。',
  ],
  ['No referer allowlist (hotlink protection)', '没有配置防盗链（Referer 白名单）'],
  [
    'This only matters when the bucket serves files to web pages directly.',
    '只有当这个桶直接给网页提供文件时才有影响。',
  ],
  ['Lifecycle rule "{}" may move small objects to {}', '生命周期规则 "$1" 可能把小文件转入 $2'],
  [
    'OSS bills objects under 64 KiB as 64 KiB in these classes, plus a request fee per transition.',
    '在这些存储类型里，OSS 把小于 64 KiB 的对象按 64 KiB 计费，每次转换还要付请求费。',
  ],
  [
    'Small objects can cost more after the move: 128 KiB minimum billing in IA classes, 40 KiB of added metadata in archive classes, and a request fee per transition.',
    '小文件转过去可能更贵：低频类最少按 128 KiB 计费，归档类每个对象多 40 KiB 元数据，每次转换还要付请求费。',
  ],
  ['{} unfinished multipart upload{} older than a day', '$1 个分片上传超过一天还没完成'],
  [
    '{} unfinished uploads were listed. Their parts are billed as storage and do not show in normal listings; their size was not measured.',
    '共列出 $1 个未完成的上传。它们的分片按存储计费，但普通列表里看不到；大小没有测量。',
  ],
  ['No lifecycle rule aborts unfinished multipart uploads', '没有清理未完成分片上传的生命周期规则'],
  [
    'The multipart abort rule covers only part of the bucket',
    '清理未完成分片的规则只覆盖了桶的一部分',
  ],
  [
    'Parts of failed uploads stay billed until someone aborts them.',
    '上传失败留下的分片会一直计费，直到有人清理。',
  ],
  ['Old object versions are kept forever', '旧版本会一直保留'],
  ['Old object versions expire in only part of the bucket', '旧版本的过期规则只覆盖了桶的一部分'],
  [
    'Versioning is {} and every overwritten or deleted version is billed. {*}',
    '版本控制状态是 $1，每个被覆盖或删除的版本都会计费。$2',
  ],
  ['Existing versions could not be listed.', '没能列出现有的历史版本。'],
  [
    'All {} entries hold {} noncurrent version{} ({}) and {} delete marker{}.',
    '全部 $1 条记录里有 $2 个旧版本（$4）和 $5 个删除标记。',
  ],
  [
    'The first {} entries (not the whole bucket) hold {} noncurrent version{} ({}) and {} delete marker{}.',
    '前 $1 条记录（不是整个桶）里有 $2 个旧版本（$4）和 $5 个删除标记。',
  ],
  ['Most listed entries are old versions or delete markers', '列出的大部分是旧版本或删除标记'],
  ['They do not show in normal listings. {*}', '它们不会出现在普通列表里。$1'],
  [
    '{} small object{} billed above actual size in cold storage classes',
    '冷存储里有 $1 个小文件的计费大小超过实际大小',
  ],
  [
    'In {*}, these hold {} but are billed as {} because of the minimum billable size.',
    '在$1中，它们实际共 $2，但因为有最小计费大小，按 $3 计费。',
  ],
  [
    'the first {} objects by key (a sample, not the whole bucket)',
    '前 $1 个对象（抽样，不是整个桶）',
  ],
  ['the whole bucket ({} object{})', '整个桶（$1 个对象）'],
  ['Table data found ({})', '发现表数据（$1）'],
  [
    'Files under a table prefix may be referenced by table metadata. Deleting them directly can break the table.',
    '表目录下的文件可能被表元数据引用，直接删除会损坏表。',
  ],

  [
    'Turn on all four flags, unless this bucket is public on purpose.',
    '打开全部 4 项保护，除非这个桶本来就要公开。',
  ],
  [
    "Check the bucket's public access settings in the Cloudflare dashboard.",
    '请到 Cloudflare 控制台查看这个桶的公开访问设置。',
  ],
  ['Set the bucket ACL to private.', '把桶 ACL 设为私有。'],
  [
    'Set the bucket ACL to private and share objects through a CDN or signed URLs.',
    '把桶 ACL 设为私有，通过 CDN 或签名链接分发文件。',
  ],
  [
    'Name the principals that need access, or add a Condition with a fixed organization, account, VPC or IP range.',
    '写明需要访问的主体，或加上固定组织、账号、VPC、IP 段的条件。',
  ],
  [
    'Turn on default encryption with provider-managed keys or KMS.',
    '用服务商托管密钥或 KMS 打开默认加密。',
  ],
  [
    'Switch to BucketOwnerEnforced once nothing depends on ACLs.',
    '确认没有依赖 ACL 之后，改为 BucketOwnerEnforced。',
  ],
  ['List your own web origins instead of "*".', '把 "*" 换成你自己的网站地址。'],
  [
    'Set a referer allowlist if the bucket serves public media.',
    '如果桶里放的是公开图片或视频，请设置 Referer 白名单。',
  ],
  [
    'If the prefix holds many small files, add a separate transition rule with a minimum size. Do not add the size filter to a rule that also expires objects, or small objects will stop expiring.',
    '如果前缀下小文件很多，另建一条带最小体积的转换规则。不要把体积过滤加到同时负责过期删除的规则上，否则小文件会不再过期。',
  ],
  [
    'An abort rule exists. Abort what it does not reach yet.',
    '已经有清理规则，请手动清理它还没处理到的部分。',
  ],
  [
    'Abort old uploads and add a lifecycle rule that aborts them after 7 days.',
    '清理旧的上传，并添加 7 天后自动清理的生命周期规则。',
  ],
  [
    'Add a lifecycle rule that aborts unfinished uploads after 7 days.',
    '添加 7 天后清理未完成上传的生命周期规则。',
  ],
  [
    'If your retention rules allow it, expire noncurrent versions after a period such as 90 days. Expired versions cannot be recovered.',
    '如果保留要求允许，让旧版本在一段时间（例如 90 天）后过期。过期后无法恢复。',
  ],
  [
    'Check that the noncurrent expiration period is as short as you need.',
    '检查旧版本的保留时间是否过长。',
  ],
  [
    'Keep small files in the standard class, or combine them into larger files.',
    '小文件留在标准存储，或合并成大文件。',
  ],
  [
    "Clean up with the table engine's own compaction and expiration commands.",
    '用表引擎自带的合并与过期命令清理。',
  ],
  [
    'Check the region, endpoint and read permissions, then run the audit again.',
    '检查地域、地址和读取权限，然后重新体检。',
  ],
  [
    'The settings of the bucket show why each one could not be read. If a permission is missing, grant it and run the audit again.',
    '每一项读不到的原因可以在桶的设置里看到。如果是缺少权限，请加上权限后重新体检。',
  ],

  // CORS probe
  ['Allowed by bucket CORS rule "{}".', '桶的 CORS 规则 "$1" 允许这个请求。'],
  [
    'Blocked: Origin "{}" + Method "{}" {} is not matched by any of the {} CORS rule(s) on bucket "{}".',
    '被拦截：桶 "$5" 的 $4 条 CORS 规则都不匹配来源 "$1"、方法 "$2"$3。',
  ],
  [
    'Live OPTIONS preflight succeeded (HTTP {}): Access-Control-Allow-Origin="{}".',
    '实际发送的 OPTIONS 预检通过（HTTP $1）：Access-Control-Allow-Origin="$2"。',
  ],
  [
    'Live OPTIONS preflight FAILED (HTTP {}): {*}.',
    '实际发送的 OPTIONS 预检没有通过（HTTP $1）：$2。',
  ],
  ['request header(s) {} not allowed', '不允许请求头 $1'],
  ['method {} is not allowed, only {}', '不允许 $1 方法，只允许 $2'],
  ['the server did not accept the request', '服务器没有接受这个请求'],
  ['ACAO="{}" did not match "{}"', '返回的允许来源是 "$1"，和 "$2" 不匹配'],
  ['missing Access-Control-Allow-Origin header', '缺少 Access-Control-Allow-Origin 响应头'],
  ['OPTIONS probe error: {*}', 'OPTIONS 探测出错：$1'],
  [
    'The CORS rules of "{}" could not be read, so nothing can be concluded.',
    '读不到 "$1" 的 CORS 规则，无法下结论。',
  ],

  // Presigned URLs
  ['Signing timestamp is in the future ({*}).', '签名时间在未来（$1）。'],
  [
    'This URL never expires: whoever has it can use it until the access key is removed.',
    '这个链接永不过期：拿到它的人可以一直使用，直到 access key 被删除。',
  ],
  ['Generate a URL with an expiry time.', '重新生成一个有过期时间的链接。'],
  [
    'Objects in {} cannot be read until they are restored, which can take hours and cost money.',
    '转为 $1 后，对象要先恢复（取回）才能读取，可能要等几个小时，并产生费用。',
  ],
  [
    'Sizes and counts are averages of the day, so they can differ from what is there now.',
    '容量和对象数是当天的平均值，可能和现在的实际数不同。',
  ],
  [
    'The bucket keeps no old versions, so there are none to list.',
    '这个桶没有开启版本控制，所以没有旧版本可列。',
  ],
  ['Credential query parameter is missing or malformed.', '缺少 Credential 参数，或格式不对。'],
  ['Generate the URL again with an official SDK.', '用官方 SDK 重新生成链接。'],
  [
    'Signing timestamp is in the future ({*}) — triggers RequestTimeTooSkewed.',
    '签名时间在未来（$1），会报 RequestTimeTooSkewed。',
  ],
  ['Sync system clock (NTP) on the signing host.', '在签名的机器上同步系统时钟 (NTP)。'],
  ['signed {} in the future', '比现在晚 $1'],
  ['expired {} ago', '已过期 $1'],
  ['valid for {}', '还有 $1'],
  ['starts in {}', '$1 后生效'],
  [
    'Expires ({}s) exceeds the V4 maximum of 604800s (7 days).',
    '有效期 $1 秒，超过了 V4 签名的上限 604800 秒（7 天）。',
  ],
  [
    'Reduce expires to <= 604800 seconds (or use CloudFront signed URLs for longer TTLs).',
    '把有效期改到 604800 秒以内；需要更久时，可以用 CloudFront 签名链接。',
  ],
  ['Presigned URL {*} (expired at {}).', '签名链接$1（过期时间 $2）。'],
  ['Presigned URL {*}.', '签名链接$1。'],
  [
    'Generate a fresh presigned URL (remember STS role credentials cap effective TTL to role session remaining lifetime).',
    '重新生成签名链接。注意：用临时凭证签名时，链接最多用到凭证过期为止。',
  ],
  ['Generate a fresh presigned URL.', '重新生成签名链接。'],
  [
    'The URL was signed with a temporary key, but {}Security-Token is missing.',
    '链接是用临时密钥签名的，但缺少 $1Security-Token。',
  ],
  [
    'Sign with the session token of the temporary credentials.',
    '签名时带上临时凭证的 session token。',
  ],
  [
    'Host region "{}" does not match Credential scope region "{}"!',
    '域名里的地域 "$1" 和签名里的地域 "$2" 不一致。',
  ],
  [
    'Sign the URL using region "{}" (or point to the regional endpoint for "{}").',
    '用地域 "$1" 重新签名，或改用 "$2" 的地域域名。',
  ],
  ['Signature query parameter is missing.', '缺少签名参数。'],
  [
    'Ensure the full URL was not truncated by a terminal/chat wrap.',
    '检查链接是否在终端或聊天里被截断了。',
  ],
  ['Re-sign the URL with a future expiration timestamp.', '重新签名，过期时间要晚于现在。'],
  [
    'Uses legacy SigV2 signing (rejected in newer AWS regions).',
    '使用旧的 V2 签名，较新的 AWS 地域会拒绝。',
  ],
  [
    'Upgrade signer to AWS Signature Version 4 (AWS4-HMAC-SHA256).',
    '改用 AWS V4 签名 (AWS4-HMAC-SHA256)。',
  ],
  ['The signature {*} (at {}).', '签名$1（$2）。'],
  [
    'Sync the clock (NTP) on the signing host, or wait until the start time.',
    '在签名的机器上同步时钟 (NTP)，或等到生效时间。',
  ],
  [
    'No presigned authentication query parameters detected (public/unsigned URL).',
    '没有发现签名参数，这是一个公开的或未签名的链接。',
  ],
  ['If bucket is private, generate a SigV4 presigned URL.', '如果桶是私有的，请生成签名链接。'],
  [
    'The signing or expiry time is missing or malformed, so the URL cannot be valid.',
    '缺少签名时间或过期时间，或格式不对，所以链接无效。',
  ],
  ['Copy the complete URL again, or generate a fresh one.', '重新复制完整的链接，或重新生成。'],
  [
    'Client MUST send exact signed header(s): {} (omitting or altering any causes 403 SignatureDoesNotMatch).',
    '请求必须原样带上这些已签名的请求头：$1。少带或改动会报 403 SignatureDoesNotMatch。',
  ],
  [
    'Pass matching {} header(s) in curl/browser/SDK request, or remove them from the signer.',
    '发请求时带上一致的 $1，或在签名时去掉它们。',
  ],

  // Preview and SQL
  [
    'Only the schema is shown. {*} A SQL query on a few columns may work.',
    '只显示结构。$1 可以试试用 SQL 只查几列。',
  ],
  ['Only the first 4 MiB were read, so the image is incomplete.', '只读取了前 4 MiB，图片不完整。'],
  ['The gzip data is damaged.', 'gzip 数据已损坏。'],
  [
    'The gzip data is damaged. Only the rows before the damage are shown.',
    'gzip 数据已损坏，只显示损坏位置之前的行。',
  ],
  [
    'A quote is never closed, so the last row may hold several lines.',
    '有一个引号没有闭合，最后一行可能包含了多行内容。',
  ],
  [
    'This file is not valid UTF-8 (it may be GBK), so some text is wrong and searching for it finds nothing. Convert it to UTF-8 first.',
    '这个文件不是有效的 UTF-8（可能是 GBK），有些文字显示不对，也搜不到。请先转成 UTF-8。',
  ],
  ['{} row(s) do not have the same number of fields as the header.', '有 $1 行的列数和表头不同。'],
  ['{} line(s) are not JSON objects and were skipped.', '有 $1 行不是 JSON 对象，已跳过。'],
  [
    'Column "{}" is text because it holds values such as "{}". So comparisons, ORDER BY, MIN and MAX go by letters: "9" is more than "10". CAST, SUM and AVG count such a value as 0 or by its first digits only. Exclude them with WHERE, or remove thousands separators with REPLACE(..., \',\', \'\'), before CAST(... AS REAL).',
    '"$1" 列按文本处理，因为里面有 "$2" 这样的值。所以比较、排序、MIN 和 MAX 都按字符算："9" 大于 "10"。CAST、SUM、AVG 会把这种值算成 0，或只取开头的数字。请先用 WHERE 排除它们，或用 REPLACE(..., \',\', \'\') 去掉千分位，再 CAST(... AS REAL)。',
  ],
  [
    'Column "{}" mixes numbers and text; they never compare as equal.',
    '"$1" 列混有数字和文本，两者比较时永远不相等。',
  ],
  [
    'Column "{}" holds numbers too long for SQLite, so it is rounded. "{}" keeps the exact digits as text.',
    '"$1" 列的数字太长，SQLite 存不下，已四舍五入。"$2" 列以文本保留了全部数字。',
  ],
  ['Booleans are 1 and 0: {}.', '布尔值显示为 1 和 0：$1。'],
  ['The SQL contains a NUL character.', 'SQL 里有 NUL 字符。'],
  ['Only one SQL statement can be run at a time.', '一次只能运行一条 SQL。'],
  ['Unterminated {} in the SQL.', 'SQL 里的 $1 没有闭合。'],
  ['SQL parameters are not supported (found "{}").', '不支持 SQL 参数（发现 "$1"）。'],
  [
    'Only read-only SELECT (or WITH ... SELECT) queries are supported.',
    '只支持只读的 SELECT（或 WITH ... SELECT）查询。',
  ],
  ['Too many SQL queries are running. Try again.', '正在运行的查询太多，请稍后再试。'],
  ['The query was stopped after {} seconds.', '查询运行超过 $1 秒，已停止。'],
  [
    'The query was stopped because it used too much memory or crashed.',
    '查询占用内存过多或崩溃，已停止。',
  ],
  [
    "Timestamps are UTC text like '2024-01-31 09:00:00'. Write '{}' in that form.",
    "时间是 UTC 文本，格式如 '2024-01-31 09:00:00'。请把 '$1' 改成这种写法。",
  ],
  [
    '{*} The query was not run. Select fewer columns. The file has {} rows and {} columns: {}.',
    '$1 查询没有运行，请少选几列。文件有 $2 行、$3 列：$4。',
  ],
  [
    'SQL works on Parquet, CSV, TSV and JSONL objects (optionally gzipped).',
    'SQL 支持 Parquet、CSV、TSV 和 JSONL 文件（可以是 gzip 压缩的）。',
  ],
  ['No rows could be read from this object.', '这个对象里读不到任何行。'],
  [
    'This object has more than 2,000 columns. Name the columns you need.',
    '这个对象超过 2,000 列，请写明需要的列。',
  ],
  ['The object changed while it was being read. Try again.', '读取过程中对象被改动了，请重试。'],
  ['This Parquet object is empty (0 bytes).', '这个 Parquet 对象是空的（0 字节）。'],
  ['Reading this needs more than the {} MiB read budget.', '需要读取的数据超过了 $1 MiB 的上限。'],
  ['Short read from a Parquet object.', 'Parquet 对象没有读完整。'],
  [
    'Reading the first rows needs {} MiB, over the {} MiB read budget.',
    '读取前几行需要 $1 MiB，超过了 $2 MiB 的上限。',
  ],

  // Inventory and tables
  [
    'Inventory file exceeded maximum decompressed size limit ({} MiB).',
    '清单文件解压后超过了 $1 MiB 的上限。',
  ],
  [
    'Inventory CSV line exceeded maximum allowed length ({} KiB).',
    '清单 CSV 里有一行超过了 $1 KiB 的上限。',
  ],
  ['Scan aborted', '扫描已停止'],
  ['{} could not be read: {*}', '无法读取 $1：$2'],
  [
    '{} holds many objects and was not read to the end, so a newer inventory may exist.',
    '$1 下对象很多，没有读完，所以可能还有更新的清单。',
  ],
  ['Inventory manifest is not valid JSON.', '清单的 manifest 不是有效的 JSON。'],
  ['Inventory manifest must be a JSON object.', '清单的 manifest 必须是 JSON 对象。'],
  [
    'Inventory has no {} column, so space use cannot be computed. Add it to the inventory configuration.',
    '清单里没有 $1 列，无法计算空间用量。请在清单配置里加上它。',
  ],
  [
    'Inventory row {} has no valid size ("{}"). If this file has no header, open its manifest.json instead so the columns are known.',
    '清单第 $1 行的大小无效（"$2"）。如果文件没有表头，请改为打开它的 manifest.json，这样才知道各列是什么。',
  ],
  ['Inventory key is required.', '请填写清单文件。'],
  [
    'This inventory describes the bucket "{}", not "{}". Open "{}" to analyze it.',
    '这份清单描述的是桶 "$1"，不是 "$2"。请打开 "$3" 再分析。',
  ],
  [
    'ORC inventory format is not supported directly; configure CSV or Parquet inventory output.',
    '不支持 ORC 格式的清单，请把清单输出改为 CSV 或 Parquet。',
  ],
  ['Inventory manifest {} lists 0 data files.', '清单 $1 里没有数据文件。'],
  [
    '{} commits ({} MiB) to replay since the last readable checkpoint',
    '最近一个可读的检查点之后还有 $1 次提交（$2 MiB）要处理',
  ],
  ['Only Delta V2 or incomplete checkpoints were found', '只找到 Delta V2 检查点或不完整的检查点'],
  ['Commits are missing from _delta_log/', '_delta_log/ 里缺少部分提交'],
  [
    '{} metadata files could be the current one; only the catalog knows which',
    '有 $1 个元数据文件都可能是当前版本，只有 catalog 知道是哪个',
  ],
  ['The current snapshot does not record its file totals', '当前快照没有记录文件总数'],
  ['The current snapshot is missing from the table metadata', '表元数据里缺少当前快照'],
  ['{} is {} MiB (limit {} MiB)', '$1 有 $2 MiB（上限 $3 MiB）'],
  ['{} is empty', '$1 是空的'],
  ['{}: got {} of {} bytes', '$1：共 $3 字节，只读到 $2 字节'],
  ['Delta V2 checkpoint with sidecar files', '带 sidecar 文件的 Delta V2 检查点'],
  [
    'Delta reader version {} is newer than this tool understands',
    'Delta reader 版本 $1 比这个工具支持的更新',
  ],
  [
    'Catalog-managed Delta table: the newest commits may exist only in the catalog',
    '由 catalog 管理的 Delta 表：最新的提交可能只在 catalog 里',
  ],
  ['No size recorded for {}', '没有记录 $1 的大小'],
  ['{} has {} rows (limit {})', '$1 有 $2 行（上限 $3 行）'],
  ['{}: decoded {} of {} rows', '$1：共 $3 行，只解析出 $2 行'],
  [
    '{} has more than {} entries, so the newest metadata file is not known',
    '$1 下超过 $2 个文件，无法确定哪个元数据文件最新',
  ],
  ['{} has more than {} entries', '$1 下超过 $2 个文件'],

  // Connections, sessions and the local server
  [
    'The connection name must start with a letter or digit and use only letters, digits, spaces, dots, dashes or underscores (64 at most).',
    '连接名必须以字母或数字开头，只能用字母、数字、空格、点、连字符和下划线，最多 64 个字符。',
  ],
  [
    'The name "sandbox" is reserved for the built-in demo.',
    '"sandbox" 是内置演示用的名字，请换一个。',
  ],
  [
    'Access Key ID and Secret Access Key are required.',
    '请填写 Access Key ID 和 Secret Access Key。',
  ],
  ['No credentials named "{}" were found.', '找不到名为 "$1" 的凭证。'],
  ['A connection named "{}" already exists.', '名为 "$1" 的连接已经存在。'],
  ['Connection "{}" not found.', '找不到连接 "$1"。'],
  ['No active turn to steer', '现在没有正在进行的回答'],
  // What S3 servers answer most often, in their own words.
  [
    'The AWS Access Key Id you provided does not exist in our records.',
    '服务商没有这个 Access Key ID，请检查是否填对。',
  ],
  [
    'The request signature we calculated does not match the signature you provided. Check your key and signing method.',
    '签名不对，请检查 Secret Access Key 是否填对。',
  ],
  ['The specified bucket does not exist', '这个桶不存在。'],
  ['The specified bucket does not exist.', '这个桶不存在。'],
  ['The specified key does not exist.', '这个对象不存在。'],
  ['Access Denied', '没有权限。'],
  ['Access Denied.', '没有权限。'],
  ['Object not found: {}', '找不到这个对象：$1'],
  ['Session not found', '找不到这个会话'],
  [
    'Connect an AI model in Settings to write SQL from text.',
    '要用文字生成 SQL，请先在设置里连接 AI 模型。',
  ],
  ['The model did not return any SQL.', '模型没有返回 SQL。'],
  ['Run the audit again to export it.', '请重新体检后再导出。'],
  ['This transfer is not running.', '这个传输已经结束。'],
  ['This question was already answered.', '这个问题已经回答过了。'],
  ['Blocked model base URL.', '这个模型地址不允许使用。'],
  ['Failed to fetch', '连不上本地服务'],

  // Plans
  ['A plan needs a goal.', '计划要有一个目标。'],
  ['Nothing to change.', '没有需要修改的内容。'],
  ['A plan needs at least one step.', '计划至少要有一步。'],
  [
    'A plan can have {} steps, not {}. Split it into two goals.',
    '一个计划最多 $1 步，现在有 $2 步。请分成两个目标。',
  ],
  ['"{}" cannot be part of a plan.', '"$1" 不能放进计划里。'],
  [
    'These steps cannot be taken out: at least one must stay.',
    '不能去掉这些步骤：至少要保留一步。',
  ],
  [
    'Step {} removes what step {} was to copy. Take both out, or none.',
    '第 $1 步要删除的，正是第 $2 步要复制的。请两步都去掉，或都保留。',
  ],
  ['Block Public Access was turned off.', '“阻止公共访问”被关掉了。'],
  ['None of its steps can be undone.', '它的步骤都不能撤销。'],
  [
    '{*} Every step is prepared against how things are now, before any step has run.',
    '$1每一步都是按现在的状态准备的，那时还没有执行任何一步。',
  ],
  [
    'An earlier step already changes the {*} of "{}". Put the complete new {} in one step.',
    '前面已有一步在修改 "$2" 的$1。请把完整的新内容放在同一步里。',
  ],
  [
    'The audit of "{}" does not show {} now, so that will not be checked afterwards.',
    '"$1" 的体检现在没有发现 $2，所以执行后不会检查它。',
  ],
  ['SQL error: {}', 'SQL 出错：$1'],
  ['The task is already going on.', '任务正在进行。'],
  ['There is nothing to go on with.', '没有可以接着做的事。'],
  ['The bucket could not be audited again.', '没能重新体检这个桶。'],
  ['Not everything could be read: {,}.', '有内容没能读取：$1。'],
  ['A new audit no longer finds it.', '重新体检后已经没有这个问题。'],
  [
    '{*}. The new rule works on its own schedule, so check again in some days.',
    '$1。新规则按自己的周期生效，请过几天再检查。',
  ],
  [
    'The delete markers are not known. Look under deleted objects to restore them.',
    '不知道对应的删除标记。请到“已删除对象”里恢复。',
  ],
  [
    'The answer to some deletes was lost, so they cannot be undone from here. Look under deleted objects to restore them.',
    '有些删除没有收到结果，所以不能在这里撤销。请到“已删除对象”里恢复。',
  ],
  [
    'The expiry date or website redirect of some objects was not copied: another connection may not support it.',
    '有些对象的过期时间或网站跳转没有拷贝：另一个连接可能不支持。',
  ],
  ['Lifecycle rule "{}": every transition needs days.', '生命周期规则 "$1"：每个转换都要写天数。'],
  ['None of these versions exist.', '这些版本都不存在。'],
  ['{} version{} no longer exist and are left out.', '有 $1 个版本已经不存在，已略过。'],
  [
    '{} of these {} delete marker{}. Removing the latest one makes the deleted object visible again: {}',
    '其中 $1 个是删除标记。去掉最新的那个，被删除的对象会重新出现：$4',
  ],
  ['{} empty folder marker{} at the source are not copied.', '来源里的 $1 个空目录标记不会拷贝。'],
  [
    'This connection uses temporary credentials. The link stops working when they expire, even if that is sooner.',
    '这个连接用的是临时凭证。凭证过期后链接就会失效，即使还没到链接的有效期。',
  ],
  ['Not confirmed.', '没有得到确认。'],
  ['Cancelled by user.', '已取消。'],

  [
    'Demo data exists only inside the program that proposed this, so it can only be applied there. Nothing was written.',
    '演示数据只存在于提议它的那个程序里，所以只能在那里执行。没有写入任何内容。',
  ],
  ['The objects are deleted permanently.', '这些对象会被永久删除。'],
  ['This storage does not offer {*} settings.', '这种存储不提供$1这项设置。'],
  [
    'This storage does not report CORS rules. Give the address of an object to test it directly.',
    '这种存储读不到 CORS 规则。请填写一个对象的地址，直接测试。',
  ],

  // Reading a bucket
  ['Bucket ACL grants access to other accounts or groups', '桶 ACL 把访问权限给了其他账号或用户组'],
  [
    'The ACL holds grants beyond the owner that match none of the standard ACLs. This audit does not list them.',
    '除了所有者，ACL 里还有其他授权，不属于任何标准 ACL。这次体检没有逐条列出。',
  ],
  [
    'Check who is named in the bucket ACL. Set it to private and use a bucket policy if they still need access.',
    '请查看桶 ACL 里有哪些人。把它设为私有，如果他们仍需访问，改用桶策略。',
  ],
  [
    'Seen in {*}. Files under a table prefix may be referenced by table metadata. Deleting them directly can break the table.',
    '在$1中发现。表目录下的文件可能被表元数据引用，直接删除会损坏表。',
  ],
  ['its size is not what the manifest says', '它的大小和清单里写的不一样'],
  [
    'from row {} on it needs {} MiB at once, over the limit of {} MiB',
    '从第 $1 行开始，一次要读 $2 MiB，超过 $3 MiB 的上限',
  ],
  [
    'None of the {} inventory data files could be read. {}: {*}',
    '清单的 $1 个数据文件都没能读取。$2：$3',
  ],
  [
    '{} of {} data files could not be read to the end. {}: {*}.',
    '$2 个数据文件中有 $1 个没能读完。$3：$4',
  ],
  ['Only the first {} of {} data files were read.', '只读了 $2 个数据文件中的前 $1 个。'],
  ['Only the first {} rows were read.', '只读了前 $1 行。'],
  ['Search aborted', '搜索已停止'],
  ['Scan aborted', '扫描已停止'],
  ['All {} objects {*} were searched.', '$2的 $1 个对象都搜过了。'],
  [
    'Not found in the part that was searched: {} objects {*}, up to the key "{}". Later keys were not looked at. Search inside a folder to go further.',
    '已搜的部分里没有找到：$2搜了 $1 个对象，到 "$3" 为止，后面的还没搜。进入子目录可以搜得更远。',
  ],
  [
    'Only part was searched: {} objects {*}, up to the key "{}". Later keys were not looked at. Search inside a folder to go further.',
    '只搜了一部分：$2搜了 $1 个对象，到 "$3" 为止，后面的还没搜。进入子目录可以搜得更远。',
  ],
  ['in the bucket', '桶里'],
  ['No answer in time', '没有及时得到回答'],
  ['This storage does not report whole-bucket totals.', '这种存储不提供整个桶的总量。'],
  [
    'Stopped after {} seconds. Open a subfolder to read it in full.',
    '读了 $1 秒后停止。进入子目录可以读完整。',
  ],
  [
    'Stopped after {} requests. Open a subfolder to read it in full.',
    '用了 $1 次请求后停止。进入子目录可以读完整。',
  ],
  ['{} of {} folders could not be read to the end: {*}', '$2 个目录中有 $1 个没能读完：$3'],
  [
    'The storage said there is more, but not how to continue.',
    '存储说还有更多内容，但没有给出继续读取的位置。',
  ],
  [
    'This file is not UTF-8 text: it holds many zero bytes. It may be UTF-16 without a byte order mark. Convert it to UTF-8 first.',
    '这个文件不是 UTF-8 文本：里面有很多零字节，可能是没有字节序标记的 UTF-16。请先转成 UTF-8。',
  ],

  // Connection check
  ['List buckets', '列出桶'],
  ['List objects', '列出对象'],
  ['Read an object', '读取对象'],
  ['List old versions', '列出旧版本'],
  ['Size and object count of the bucket', '桶的容量和对象数'],
  ['Account that owns the buckets', '桶所属的账号 ID'],
  ['Cloud Monitor, one request for many buckets', '云监控：批量查询'],
  ['Cloud Monitor, one request for each number', '云监控：逐项查询'],
  ['Block public access', '阻止公开访问'],
  ['Bucket policy', '桶策略'],
  ['Bucket ACL', '桶 ACL'],
  ['Lifecycle rules', '生命周期规则'],
  ['CORS rules', '跨域规则'],
  ['Versioning', '版本控制'],
  ['Default encryption', '默认加密'],
  ['Object ownership', '对象所有权'],
  ['Referer list', '防盗链'],
  ['Access logging', '访问日志'],
  ['Unfinished uploads', '未完成的上传'],
  ['Bucket settings', '桶设置'],
  ['Everything else', '其余项目'],
  ['Works', '正常'],
  ['Works. The bucket has no objects at the top.', '正常。桶的第一层没有对象。'],
  ['{} found', '找到 $1 个'],
  ['No object to try it on.', '没有对象可以试读。'],
  [
    'No bucket to try it on. Name one that this key may read.',
    '没有可以检查的桶。请先打开一个这个密钥能读的桶。',
  ],
  ['From {}, measured {}, {} days of history', '来自 $1，统计时间 $2，有 $3 天的历史'],
  ['{} days, last one {}', '$1 天的数据，最近一天是 $2'],
  ['{} characters', '已取得（$1 个字符）'],
  ['The answer has no values for this bucket.', '有应答，但没有这个桶的数据。'],
  ['Not offered by this storage.', '这种存储没有这个功能。'],
  ['Could not be read.', '读不到。'],
  ['The bucket was not found.', '找不到这个桶。'],
  ['No answer within 45 seconds.', '45 秒内没有应答。'],

  // Baidu BOS
  ['BOS did not say which account owns these buckets.', 'BOS 没有说明这些桶属于哪个账号。'],
  [
    'A BOS lifecycle rule does exactly one thing, but "{}" has {} actions. Use one rule for each action.',
    'BOS 的一条生命周期规则只能做一件事，但“$1”有 $2 个动作。请每个动作写一条规则。',
  ],
  [
    'Rule "{}": a minimum object size cannot be set for BOS here.',
    '规则“$1”：这里不能给 BOS 设置最小对象大小。',
  ],
  ['BOS gave {} rules in an unknown form.', 'BOS 返回的 $1 规则格式无法识别。'],
  ['BOS cannot be reached: {}', '连不上 BOS：$1'],
  [
    '{} answered without a list of metrics. It holds: {}.',
    '$1 有应答，但没有指标列表。应答里有：$2。',
  ],
  ['BOS gave an answer that is not JSON.', 'BOS 返回的内容不是 JSON。'],

  // Totals from the clouds
  [
    '{} refused the request. Allow {} for this key to see bucket totals.',
    '$1 拒绝了请求。给这个密钥加上 $2 权限，就能看到桶的总量。',
  ],
  ['reading Cloud Monitor (BCM)', '读取云监控（BCM）的'],
  ['Baidu Cloud Monitor failed: {}', '百度云监控返回错误：$1'],
  ['Not included: {}. {*}', '未计入：$1。$2'],
  [
    '{} refused the request. Allow {*} for this key to see bucket totals. ({})',
    '$1 拒绝了请求。给这个密钥加上 $2 权限，就能看到桶的总量。（$3）',
  ],
  [
    '{} has no storage numbers for this bucket. An empty bucket has none, and a new one gets them after a day or two.',
    '$1 没有这个桶的容量数据。空桶没有数据，新建的桶要过一两天才有。',
  ],
  ['{} did not answer within 10 seconds.', '$1 在 10 秒内没有回答。'],
  ['{} cannot be reached: {}', '连不上 $1：$2'],
  ['{} gave an answer that is not JSON (status {}).', '$1 返回的不是 JSON（状态码 $2）。'],
  ['OSS has not measured this bucket yet.', 'OSS 还没有统计这个桶。'],
  ['OSS returned no bucket info.', 'OSS 没有返回桶的信息。'],
  [
    'OSS keeps no history of these numbers, and they can be more than an hour old.',
    'OSS 不保留这些数字的历史，数字可能是一个多小时前的。',
  ],
  ['The parts of unfinished uploads hold {} bytes.', '未完成上传的分片占 $1 字节。'],
  ['Includes old versions.', '包含旧版本。'],
  ['BOS did not say which account owns this bucket.', 'BOS 没有说明这个桶属于哪个账号。'],
  [
    'Object names with "." or ".." as a folder are not supported for OSS: {}',
    'OSS 不支持以 "." 或 ".." 作为目录的对象名：$1',
  ],
  [
    'OSS truncated the bucket list but returned no next marker.',
    'OSS 的桶列表没有列完，但没有给出继续的位置。',
  ],
  [
    'The listing is truncated but the provider returned no next marker.',
    '列表没有列完，但存储没有给出继续的位置。',
  ],
  [
    'The upload body is not the announced {} bytes; nothing was stored.',
    '上传的内容不是声明的 $1 字节，没有写入任何内容。',
  ],
  [
    'The endpoint {} serves only the bucket "{}", not "{}".',
    '地址 $1 只用于桶 "$2"，不能访问 "$3"。',
  ],
  [
    'The endpoint {} is the address of one bucket. Set the Default Bucket to its name.',
    '地址 $1 是某一个桶的地址。请把默认桶设为它的名字。',
  ],
  ['COS did not say whether the object has its own ACL.', 'COS 没有说明这个对象是否有自己的 ACL。'],
  ['Unreadable COS bucket policy.', '无法读取 COS 桶策略。'],
  [
    'BOS showed these lifecycle rules only over S3, which can leave out parts of them, so they are not changed here. Allow this key to read lifecycle rules (GetBucketLifecycle), or change them in the BOS console.',
    'BOS 只通过 S3 接口给出了这些生命周期规则，可能不完整，所以这里不做修改。请给这个密钥读取生命周期规则的权限（GetBucketLifecycle），或在百度云控制台修改。',
  ],
  [
    'The endpoint answered, but not as an object store. Check the endpoint address and port.',
    '这个地址有回应，但不是对象存储。请检查地址和端口。',
  ],
  [
    'This object is archived, so its content cannot be read. Restore it in the console of your cloud first, which can take hours and cost money.',
    '这个对象已归档，读不到内容。请先在云厂商的控制台恢复（取回），可能要等几个小时，并产生费用。',
  ],
  ['Not found: this object or bucket does not exist.', '找不到：这个对象或桶不存在。'],
  [
    'Access denied. Check the access key, the secret and their permissions here.',
    '没有权限。请检查 access key、secret 以及它们在这里的权限。',
  ],
  [
    'The store refused the request. Check the region, and that temporary credentials have not expired.',
    '存储拒绝了请求。请检查地域，以及临时凭证是否过期。',
  ],
  [
    'The bucket is in another region or needs another endpoint.',
    '这个桶在别的地域，或需要用别的地址。',
  ],
  ['The store answered with status {} and no reason.', '存储返回状态码 $1，没有说明原因。'],
  ['Object not found (404)', '找不到这个对象 (404)'],
  ['Access denied (403)', '没有权限 (403)'],
  ['Download failed (HTTP {})', '下载失败 (HTTP $1)'],

  // Testing a connection
  ['{*} (names no region: {} is assumed)', '$1（没有写地域，按 $2 处理）'],
  [
    'If the key is right, it may lack {}. Set a Default Bucket name in the connection settings.',
    '如果密钥没错，可能是缺少 $1 权限。请在连接设置里填写默认桶名。',
  ],
  [
    'If the key is right, it may lack {}. Set the Default Bucket to the full name of a bucket, e.g. {}.',
    '如果密钥没错，可能是缺少 $1 权限。请把默认桶设为桶的完整名称，例如 $2。',
  ],
  [
    'Check the AccessKey ID, its secret and the region (e.g. oss-cn-hangzhou).',
    '请检查 AccessKey ID、secret 和地域（例如 oss-cn-hangzhou）。',
  ],
  [
    'Secret Access Key or Region/Endpoint mismatch — verify credentials and path-style setting.',
    'Secret Access Key、地域或地址不匹配，请检查密钥和 path-style 设置。',
  ],
  [
    'Network/Endpoint unreachable — verify Endpoint URL and protocol (http:// vs https://).',
    '连不上这个地址，请检查地址和协议（http:// 或 https://）。',
  ],
  [
    'BOS offers this region over HTTP only: the secret key is never sent, but object data is not encrypted on the way.',
    'BOS 的这个地域只支持 HTTP：密钥不会被发送，但对象内容在传输中没有加密。',
  ],
  ['Active AWS_ACCESS_KEY_ID environment variables', '环境变量 AWS_ACCESS_KEY_ID'],
  [
    'The URL was signed with a temporary key, but the security token parameter is missing.',
    '这个链接是用临时密钥签名的，但缺少安全令牌参数。',
  ],
  ['Sign with the session token of the temporary credentials.', '签名时请带上临时凭证的会话令牌。'],

  // The agent
  ['Nobody answered: {*}', '没有人回答：$1'],
  ['Earlier messages were summarised for the model.', '较早的对话已压缩成摘要发给模型。'],
  ['Earlier messages could not be summarised: {*}', '较早的对话没能压缩：$1'],
  ['Request body too large', '请求内容太大'],
  ['Invalid JSON request body', '请求内容不是有效的 JSON'],
  ['Request body must be a JSON object', '请求内容必须是一个 JSON 对象'],
  [
    'The conversation is longer than this model can read ({}). Start a new conversation, or pick a model with a larger context.',
    '对话太长，超过了这个模型能读的长度（$1）。请开始新对话，或换一个上下文更大的模型。',
  ],
  [
    'The conversation was longer than this model can read. Its earlier part was summarised.',
    '对话太长，这个模型读不下，已概括较早的部分。',
  ],
  [
    'The conversation is longer than this model can read. Older results were left out.',
    '对话太长，这个模型读不下，已略去较早的结果。',
  ],
  ['The upload was given up: no data arrived for {} seconds.', '上传已放弃：$1 秒内没有收到数据。'],

  // Goals
  ['Not public', '不公开'],
  ['Kept for at least {} day{}', '至少保留 $1 天'],
  ['Deleted after {} day{}', '$1 天后删除'],
  ['Moved to infrequent access after {} day{}', '$1 天后转为低频'],
  ['Moved to archive after {} day{}', '$1 天后转为归档'],
  ['Unfinished uploads removed after {} day{}', '未完成的上传 $1 天后清理'],
  ['Old versions removed after {} day{}', '旧版本 $1 天后清理'],
  ['At most {} of growth in 30 days', '30 天内最多增长 $1'],
  ['At most {}', '最多 $1'],
  ['The bucket ACL is {}.', '桶的 ACL 是 $1。'],
  ['The bucket ACL becomes {}.', '桶的 ACL 会变成 $1。'],
  ['The policy statement without a name lets anyone in.', '一条没有名字的策略语句允许任何人访问。'],
  [
    'The policy statement without a name lets anyone in under "{}".',
    '一条没有名字的策略语句允许任何人访问 "$1" 下的内容。',
  ],
  ['The policy statement "{}" lets anyone in.', '策略语句 "$1" 允许任何人访问。'],
  [
    'The policy statement "{}" lets anyone in under "{}".',
    '策略语句 "$1" 允许任何人访问 "$2" 下的内容。',
  ],
  ['The policy statement {} lets anyone in{}.', '策略语句 $1 允许任何人访问$2。'],
  [
    'Block Public Access is not fully on, so single objects can still be made public.',
    '公共访问阻止没有全部打开，单个对象仍可能被设为公开。',
  ],
  [
    'The API of R2 does not say whether public access is on. Look in the Cloudflare dashboard.',
    'R2 的接口不说明是否开放了公共访问，请到 Cloudflare 控制台查看。',
  ],
  ['Could not be read: {,}.', '读不到：$1。'],
  ['This storage does not say who can read the bucket.', '这种存储不说明谁能读取这个桶。'],
  [
    'A single object can have a public ACL of its own. That is not visible here.',
    '单个对象可能有自己的公开 ACL，这里看不到。',
  ],
  ['This storage does not show its lifecycle rules.', '这种存储不提供生命周期规则。'],
  ['It could not be read whether the bucket keeps old versions.', '读不到这个桶是否保留旧版本。'],
  ['No connection shows this bucket.', '没有连接能看到这个桶。'],
  [
    'Single objects outside the public folder can be public too, because ACLs are on for this bucket.',
    '这个桶启用了 ACL，公开目录以外的单个对象也可能是公开的。',
  ],
  [
    'Rule "{}" removes old versions after {} day, so an object that is overwritten or deleted elsewhere is gone then.',
    '规则“$1”在 $2 天后清理旧版本，所以在别处被覆盖或删除的对象到时就没有了。',
  ],
  [
    'Rule "{}" removes old versions after {} days, so an object that is overwritten or deleted elsewhere is gone then.',
    '规则“$1”在 $2 天后清理旧版本，所以在别处被覆盖或删除的对象到时就没有了。',
  ],
  ['The size could not be read again. {*}', '容量没能重新读取。$1'],
  ['The newest size is from {}.', '最新的容量数据是 $1 的。'],
  ['The bucket would grow by more than that.', '桶的增长会超过这个数。'],
  ['BOS gave an ACL in an unknown form.', 'BOS 返回的 ACL 格式无法识别。'],
  [
    'This goal was changed in the meantime. Nothing was saved.',
    '这个目标刚刚被改过，没有保存。请重新打开再改。',
  ],
  ['Not checked yet.', '还没有检查。'],
  ['It holds {}.', '现在有 $1。'],
  ['It grew by {} in {} day{}.', '$2 天增长了 $1。'],
  [
    'There are only {} day{} of history so far. 25 days are needed.',
    '目前只有 $1 天的记录，至少需要 25 天。',
  ],
  ['It is not clear when rule "{}" deletes objects.', '不清楚规则 "$1" 什么时候删除对象。'],
  ['This storage does not report the size of a bucket.', '这种存储不提供桶的容量。'],
  ['No answer.', '没有收到回答。'],
  ['No rule deletes the objects.', '没有规则会删除对象。'],
  ['No rule deletes the objects under "{}".', '"$1" 下没有规则会删除对象。'],
  ['The objects are deleted only after {} day{}.', '对象要 $1 天后才删除。'],
  ['The objects are deleted only after {} day{} under "{}".', '"$3" 下对象要 $1 天后才删除。'],
  [
    'The bucket keeps old versions, and no rule deletes them.',
    '桶保留旧版本，但没有规则会删除它们。',
  ],
  [
    'The bucket keeps old versions, and no rule deletes them under "{}".',
    '"$1" 下桶保留旧版本，但没有规则会删除它们。',
  ],
  ['The old versions stay for {} day{} more.', '旧版本还会再保留 $1 天。'],
  ['The old versions stay for {} day{} more under "{}".', '"$3" 下旧版本还会再保留 $1 天。'],
  ['No rule removes unfinished uploads.', '没有规则会清理未完成的上传。'],
  [
    'MinIO removes unfinished uploads by a setting of the server, after 24 hours unless it was changed. It cannot be read here, and no rule for it can be added.',
    'MinIO 由服务器设置来清理未完成的上传，默认 24 小时后清理。这里读不到这个设置，也无法为它添加规则。',
  ],
  [
    'Abort old uploads. MinIO aborts them itself after the time in stale_uploads_expiry.',
    '中止旧的上传。MinIO 会在 stale_uploads_expiry 设定的时间后自行中止它们。',
  ],
  [
    'The community edition of MinIO has no CORS rules for a bucket and will refuse this. There, CORS is a setting of the whole server.',
    'MinIO 社区版没有桶级跨域规则，会拒绝这项变更。在社区版里，跨域是整个服务器的设置。',
  ],
  [
    'The community edition of MinIO refuses rules that abort unfinished uploads. It aborts them itself.',
    'MinIO 社区版不接受中止未完成上传的规则，它会自行中止。',
  ],
  ['After this, "{}" no longer meets the goal "{*}".', '这样做之后，"$1" 就超出目标“$2”了。'],
  [
    'The settings of "{}" could not be read, so it is not known whether a goal would be broken: {*}',
    '读不到 "$1" 的设置，无法确认是否会违反目标：$2',
  ],
  ['The objects are deleted after {} day{} already.', '对象在 $1 天后就已经被删除了。'],
  [
    'The objects are deleted after {} day{} already under "{}".',
    '"$3" 下的对象在 $1 天后就已经被删除了。',
  ],
  [
    'Rule "{}" is about more than this goal. What else it deletes under "{}" stays longer too.',
    '规则 "$1" 管的不只是这个目标：它在 "$2" 下删除的其他对象也会保留更久。',
  ],
  [
    'Rule "{}" is about more than this goal. What else it deletes in the whole bucket stays longer too.',
    '规则 "$1" 管的不只是这个目标：它在整个桶里删除的其他对象也会保留更久。',
  ],
  [
    'In {} bucket(s) a rule that was made for this goal goes on as before: {}. The next step is to remove it.',
    '有 $1 个桶里，当初为这个目标写的规则还在照旧执行：$2。下一步是删除它们。',
  ],
  [
    'In {} bucket(s) a rule of your own does exactly what this goal asked for. It may have been changed for it and stays as it is, so look at it: {}.',
    '有 $1 个桶里，你自己的一条规则正好和这个目标的要求一样。它可能是为这个目标改过的，现在保持不变，请看一下：$2。',
  ],
  [
    'The empty folder "{*}" itself stays, because the top level has no name.',
    '空文件夹“$1”本身留在原处，因为最上层没有名字。',
  ],
  ['There is nothing here to move.', '这里没有可以移动的内容。'],
  ['Remove the old rules of the goal "{*}"', '删除目标“$1”留下的旧规则'],
  ['The goal left no rules behind.', '这个目标没有留下旧规则。'],
  ['"{}" did not change or remove a goal.', '"$1" 没有修改或删除过目标。'],
  [
    'Other rules of this bucket were changed since. They stay as they are now.',
    '这个桶的其他规则后来改过，它们保持现在的样子。',
  ],
  [
    'This goal was changed in the meantime. Nothing was saved.',
    '这个目标刚刚被别处改过，没有保存。',
  ],
  [
    'Somebody changed the goal in the meantime, so it stays as it is now. What was undone may not meet it.',
    '这个目标刚刚被别处改过，所以保持现在的样子。撤销后的设置可能不符合它。',
  ],

  // Files and folders
  ['A folder must end with "/": "{}".', '目录必须以 "/" 结尾："$1"。'],
  [
    '"{}" holds more than {} objects, which is too many for one change. A lifecycle rule for this folder can delete or move them at any size. For a copy, use sync.',
    '"$1" 里超过 $2 个对象，一次处理不了。可以给这个目录设一条生命周期规则来删除或转换，多大都行；复制请用同步。',
  ],
  ['There is nothing in this folder.', '这个目录里没有东西。'],
  [
    'destKey names one object. Use destPrefix for several.',
    'destKey 只能给一个对象命名，多个对象请用 destPrefix。',
  ],
  ['The name of an object cannot end with "/".', '文件名不能以 "/" 结尾。'],
  ['"{}" does not start with "{}".', '"$1" 不以 "$2" 开头。'],
  ['A folder cannot be moved into itself.', '不能把目录移动到它自己里面。'],
  [
    '{} object(s) stay where they are, because something else has that name at the destination: {}',
    '$1 个对象留在原处，因为目标位置已有同名文件：$2',
  ],
  [
    '{} archived object(s) stay where they are, because they must be restored first: {}',
    '$1 个归档对象留在原处，需要先恢复：$2',
  ],
  [
    'The source keeps versions, so the old copies stay there and are billed too.',
    '原来的桶保留历史版本，旧的副本会留在那里，也照常计费。',
  ],
  [
    'The bucket keeps versions, so the old copies stay and are billed too.',
    '这个桶保留历史版本，旧的副本会留下来，也照常计费。',
  ],
  ['{} more are left out for such a reason.', '还有 $1 个因为类似原因略过。'],
  [
    'It has access settings (ACL) of its own, which a move would lose. {*}',
    '它有自己的访问权限（ACL），移动会丢掉这些设置。$1',
  ],
  [
    'Its tags could not be read, so a move would lose them. {*}',
    '读不到它的标签，移动会丢掉标签。$1',
  ],
  [
    'Its expiry date or website redirect cannot be copied, so a move would lose them. {*}',
    '它的过期时间或网页跳转无法复制，移动会丢掉。$1',
  ],
  ['It stays where it is.', '它留在原处。'],
  ['{*} The original was not deleted, so both are there.', '$1原文件没有删除，两份都在。'],
  ['The copy could not be found afterwards.', '复制后找不到副本。'],
  ['The copy does not look like the original.', '副本和原文件不一致。'],
  [
    'The original is encrypted with a KMS key and the copy is not.',
    '原文件用 KMS 密钥加密，副本没有。',
  ],
  [
    'It was changed while it was copied. The original was not deleted, so both are there.',
    '复制期间它被改过。原文件没有删除，两份都在。',
  ],
  [
    'It was copied, but the original could not be deleted, so both are there: {*}',
    '已复制，但原文件删不掉，两份都在：$1',
  ],
  ['Nothing was moved.', '没有移动任何对象。'],
  ['The moved objects were changed or deleted since.', '移动过去的对象后来被改过或删除了。'],
  [
    '{} of the moved objects were changed or deleted since and are left alone.',
    '$1 个移动过去的对象后来被改过或删除了，不再处理。',
  ],
  ['The proxy {} does not answer.', '代理 $1 没有响应。'],
  ['The proxy {} refused {} ({}).', '代理 $1 拒绝连接 $2（$3）。'],
  ['The proxy {} failed: {}', '代理 $1 出错：$2'],
  ['No rule removes unfinished uploads under "{}".', '"$1" 下没有规则会清理未完成的上传。'],
  ['Unfinished uploads are removed only after {} day{}.', '未完成的上传要 $1 天后才清理。'],
  [
    'Unfinished uploads are removed only after {} day{} under "{}".',
    '"$3" 下未完成的上传要 $1 天后才清理。',
  ],
  ['No rule removes old versions.', '没有规则会清理旧版本。'],
  ['No rule removes old versions under "{}".', '"$1" 下没有规则会清理旧版本。'],
  ['Old versions are removed only after {} day{}.', '旧版本要 $1 天后才清理。'],
  ['Old versions are removed only after {} day{} under "{}".', '"$3" 下旧版本要 $1 天后才清理。'],
  ['No rule moves the objects to archive.', '没有规则会把对象转为归档。'],
  ['No rule moves the objects to archive under "{}".', '"$1" 下没有规则会把对象转为归档。'],
  ['No rule moves the objects to infrequent access.', '没有规则会把对象转为低频。'],
  [
    'No rule moves the objects to infrequent access under "{}".',
    '"$1" 下没有规则会把对象转为低频。',
  ],
  ['The objects are moved only after {} day{}.', '对象要 $1 天后才转换。'],
  ['The objects are moved only after {} day{} under "{}".', '"$3" 下对象要 $1 天后才转换。'],
  ['Rule "{}" deletes objects after {} day{}.', '规则 "$1" 在 $2 天后就删除对象。'],
  [
    'Rule "{}" deletes objects under "{}" after {} day{}.',
    '规则 "$1" 在 $3 天后就删除 "$2" 下的对象。',
  ],
  [
    'Rule "{}" does this for only some objects{}, or under conditions that cannot be judged here.',
    '规则 "$1" 只对部分对象这样做，或带有这里无法判断的条件。',
  ],
  [
    'Rule "{}" moves only some objects{}, or in a way that cannot be judged here.',
    '规则 "$1" 只转换部分对象，或者转换方式在这里无法判断。',
  ],
  [
    'This breaks the goal "{*}". {*} Change the goal first, or add an exception to it.',
    '这违反目标“$1”。$2请先修改目标，或给它加一个例外。',
  ],
  [
    '{} of the objects {} younger than {} days, for example {}.',
    '其中 $1 个对象还不到 $3 天，例如 $4。',
  ],
  ['The bucket would become larger than that.', '写入后，这个桶会超过上限。'],
  ['Invalid goal: {}', '目标的格式不对：$1'],
  ['"{}" does not belong to a {} goal.', '"$1" 不适用于这种目标（$2）。'],
  [
    'A tiering goal needs the days and where the objects go.',
    '请填写多少天后转换，以及转为低频还是归档。',
  ],
  ['The goal has no number.', '请至少填写一个数字。'],
  [
    'Objects cannot be kept for longer than the time after which they are deleted.',
    '“至少保留”的天数不能比“多久后删除”更长。',
  ],
  [
    'The provider reports the size of whole buckets, so this goal cannot have folders.',
    '云厂商只统计整个桶的容量，所以这种目标不能限定目录。',
  ],
  [
    'A lifecycle rule cannot leave out one folder. Limit the goal to the folders it is about instead.',
    '生命周期规则没法单独排除一个目录。请改为只选择目标要管的目录。',
  ],
  [
    'No setting limits the size of a bucket. Decide what can be deleted or moved: folders that no rule looks after are listed under unmanaged data.',
    '没有哪项设置能限制桶的容量，需要你决定删除或转移哪些内容。可以先看首页“没有规则管的数据”。',
  ],
  [
    'Lifecycle rule "{}" has settings that cannot be edited here (tags, dates, version counts or provider-specific fields). Edit it in the provider console.',
    '生命周期规则 "$1" 含有这里不能修改的设置（标签、日期、版本数量或厂商专有字段）。请到云厂商控制台修改。',
  ],
  [
    'It is not known here which storage class of this provider means archive. Add the rule in the provider console.',
    '这里不知道这家厂商的归档对应哪种存储类型，请到云厂商控制台添加规则。',
  ],
  [
    'It is not known here which storage class of this provider means {}. Add the rule in the provider console.',
    '这里不知道这家厂商的低频对应哪种存储类型，请到云厂商控制台添加规则。',
  ],
  [
    'S3 moves objects to infrequent access after 30 days at the earliest.',
    'S3 最早只能在 30 天后转为低频。',
  ],
  [
    'Whoever reads this bucket without credentials today loses access, a website too.',
    '现在不用密钥就能读取这个桶的人（包括网站访客）将无法访问。',
  ],
  [
    'Some objects have access settings (ACL) of their own. The copies do not have them and follow their new bucket.',
    '部分对象有单独的访问权限（ACL）。拷贝后不会保留，改为跟随新桶的权限。',
  ],
  [
    'Some objects are encrypted with a KMS key. The copies are not.',
    '部分对象用 KMS 密钥加密，拷贝后没有用 KMS 加密。',
  ],
  [
    'Access settings (ACL) that single objects have of their own are not copied. Where they cannot be read, the receipt does not mention it.',
    '对象单独设置的访问权限（ACL）不会一起拷贝。读不到这些权限时，回执里不会提示。',
  ],
  ['An exception is added to the goal "{*}".', '会给目标“$1”加上例外。'],
  ['The goal "{*}" is removed.', '会移除目标“$1”。'],
  [
    'The goal "{*}" does not go with this one: removing old versions earlier than that would lose what was replaced or deleted. No rule for old versions can be added where both apply.',
    '目标“$1”和这个目标有冲突：过早删除旧版本，会让被覆盖或误删的内容提前丢失。两个目标都管的地方，不会添加删除旧版本的规则。',
  ],
  [
    'The steps of this undo belong together. Undo fewer instead.',
    '这次撤销的各个步骤不能单独去掉。如果只想撤销一部分，请重新选择要撤销的桶。',
  ],
  ['There is no such step.', '没有这个步骤。'],
  ['A goal can have {} exceptions.', '一个目标最多有 $1 个例外。'],
  [
    'This was done for the goal "{*}", which still stands. To undo it, leave the bucket out of the goal or remove the goal at the same time.',
    '这是为了目标“$1”做的修改，而这个目标还在。要撤销，需要同时把桶设为例外，或者移除目标。',
  ],
  [
    'No rule for old versions is added, because of the goal "{*}".',
    '因为目标“$1”，没有添加删除旧版本的规则。',
  ],
  ['The bucket will still not surely meet this goal. {*}', '执行后，这个桶仍不能确定符合目标。$1'],
  [
    'Nothing that is seen here is public now. Should single objects be public, they no longer are.',
    '目前没有看到公开的内容。如果有单独设为公开的对象，它们也会变为不公开。',
  ],
  [
    '{} bucket(s) are not part of this, because it is not known whether they meet the goal.',
    '有 $1 个桶不在其中，因为不知道它们是否符合目标。',
  ],
  [
    '"{}" could not be read, so buckets may be missing: {*}',
    '没能读取“$1”，可能漏掉了其中的桶：$2',
  ],
  ['The goal was not changed, because nothing was undone.', '没有撤销任何内容，所以目标没有改动。'],
  [
    'No exception was added for {}, because nothing was undone there.',
    '$1 没有撤销成功，所以没有加上例外。',
  ],
  ['No bucket needs anything for "{*}".', '没有桶需要为“$1”做修改。'],
  [
    'These are the first {} of {}. Propose it again afterwards for the rest.',
    '这是 $2 个桶中的前 $1 个，完成后请再处理剩下的。',
  ],
  [
    'Another change is writing the {} right now: {*}. Nothing was written. Try again when it is finished.',
    '另一项变更正在修改同一项设置（$1）：$2。这次没有写入任何内容，请等它完成后再试。',
  ],
  [
    'Only {} of {} buckets were checked, because the time ran out.',
    '时间不够，$2 个桶里只检查了 $1 个。',
  ],
  [
    '{*} deletes {} of them ({}) soon, because they are older than {} days.',
    '$1：其中 $2 个对象（$3）已超过 $4 天，很快会被删除。',
  ],
  [
    '{*} deletes at least {} of them ({}) soon, because they are older than {} days.',
    '$1：其中至少 $2 个对象（$3）已超过 $4 天，很快会被删除。',
  ],
  [
    'Single objects in these folders can still be public, because ACLs are on for this bucket.',
    '这个桶启用了 ACL，所以这些目录里的单个对象仍可能是公开的。',
  ],
  [
    'The bucket ACL is about more than this goal, so what is public outside of it closes too.',
    '桶 ACL 对整个桶生效，目标范围以外的公开内容也会一起关闭。',
  ],
  [
    'A policy statement is about more than this goal, so what is public outside of it closes too.',
    '桶策略的这条规则管的范围比目标更大，目标范围以外的公开内容也会一起关闭。',
  ],
  ['Includes old versions and the parts of unfinished uploads.', '包含旧版本和未完成上传的分片。'],
  [
    '{} is about more than this goal, so what is public outside of it closes too.',
    '$1 管的范围比目标更大，目标范围以外的公开内容也会一起关闭。',
  ],
  [
    'The goals stay as they are now. Change them on the first page if they should too.',
    '目标保持现在的样子。如果也要改回，请到首页修改目标。',
  ],
  ['There is no goal "{}".', '没有这个目标："$1"。'],
  ['Which goal?', '请说明是哪个目标。'],
  ['The goal already says this.', '目标已经是这样了。'],
  ['No bucket can meet this goal and "{*}" at the same time.', '没有桶能同时符合这个目标和“$1”。'],
  ['No known bucket matches this goal.', '目前没有桶在这个目标的范围内。'],
  ['It is about {} bucket(s) now: {*}.', '目前涉及 $1 个桶：$2。'],
  [
    '{} meet it, {} do not, {} are not known or not checked yet.',
    '$1 个符合，$2 个不符合，$3 个未知或还没检查。',
  ],
  ['A goal changes nothing in the cloud by itself.', '目标本身不会改动云上的任何东西。'],
  [
    'What this goal stopped until now can become possible.',
    '这个目标原来拦截的操作，之后可能会放行。',
  ],
  ['This goal was changed again after this.', '这个目标之后又被改过。'],
  ['This goal does not exist any more.', '这个目标已经不存在了。'],
  ['A goal is not a step.', '目标不能作为一个步骤。'],
  ['Not a goal.', '这不是目标。'],
  ['New goal: {*}', '新目标：$1'],
  ['Change goal: {*}', '修改目标：$1'],
  ['Remove goal: {*}', '移除目标：$1'],
  ['The goal is not about this bucket.', '目标不涉及这个桶。'],
  ['It meets the goal.', '它已经符合目标。'],
  ['There is nothing here that could change this.', '这里没有能改善它的设置。'],
  ['The bucket could not be checked again.', '没能重新检查这个桶。'],
  ['The bucket now meets the goal "{*}".', '这个桶现在符合目标“$1”。'],
  [
    'The bucket ACL has grants of its own, which would be lost. Edit it in the provider console.',
    '桶的 ACL 含有自定义授权，在这里修改会丢失它们。请到云厂商控制台修改。',
  ],
  [
    'The original disappeared while it was copied. The copy was left at the destination.',
    '原对象在拷贝过程中消失，目标位置的副本已保留。',
  ],
  ['Nothing to copy.', '没有需要拷贝的对象。'],
  ['Default encryption changes from {} to {}.', '默认加密将从 $1 改为 $2。'],
  [
    'Anyone with this link can download "{}" for more than 24 hours ({} hours).',
    '拿到这个链接的人在超过 24 小时（$2 小时）内都可以下载 "$1"。',
  ],
  [
    'Inventory manifest {} exceeds the {} MiB size limit.',
    '清单文件 $1 超过了 $2 MiB 的大小上限。',
  ],
  ['The compressed SVG could not be decompressed cleanly.', '这个压缩 SVG 无法完整解压。'],
  ['Invalid imported connection name "{}".', '导入的连接名称 "$1" 无效。'],
  ['Expires ({}s) must be greater than 0.', '有效期（$1 秒）必须大于 0。'],
  [
    'Set expires to a positive number of seconds between 1 and 604800.',
    '请将有效期设为 1 到 604800 之间的正整数秒。',
  ],
]

/** These fit many sentences, so they come last, and only for a single sentence. */
const BROAD: Array<[string, string]> = [
  ['Rule "{}": {*}.', '规则 "$1"：$2。'],
  ['{} and {} more', '$1，以及另外 $2 个'],
  ['{} and more', '$1 等'],
  ['This change {*}.', '这个变更$1。'],
  ['{*}, and {*}', '$1；$2'],
]

let exact: Map<string, string> | undefined
let rules: Array<{ match: RegExp; kinds: string[]; zh: string; broad: boolean }> | undefined
const compile = () => {
  exact = new Map()
  const out: Array<{ match: RegExp; kinds: string[]; zh: string; broad: boolean }> = []
  const all = [...TEXT, ...BROAD]
  for (let i = 0; i < all.length; i++) {
    const [en, zh] = all[i]!
    if (!en.includes('{')) {
      if (!exact.has(en)) exact.set(en, zh)
      continue
    }
    const kinds: string[] = []
    const source = en.replace(/\{([*,;]?)\}|[\\^$.*+?()[\]{}|]/g, (part, kind, at) => {
      if (kind === undefined) return `\\${part}`
      kinds.push(kind)
      if (kind === '' && en[at - 1] === '"' && en[at + 2] === '"') return '([^"]*)'
      return '([\\s\\S]*?)'
    })
    out.push({ match: new RegExp(`^${source}$`), kinds, zh, broad: i >= TEXT.length })
  }
  return out
}

const RULE = '(?:Not public|(?:Kept|Deleted|Moved|Unfinished uploads|Old versions|At most) [^;:"]+)'
const GOAL = new RegExp(
  `^(${RULE}(?:; ${RULE})*): (.+?)(?: on (.+?))?(?: under (.+?))?(?:, except (.+))?$`,
)

const RULES = new RegExp(`^${RULE}(?:; ${RULE})+$`)

/** A goal as one sentence. Its parts are optional, so no single pattern fits. */
function goalInChinese(text: string): string | undefined {
  const found = GOAL.exec(text)
  if (!found) return undefined
  const [, rule, buckets, connections, folders, except] = found
  const list = (names: string) => names.replaceAll(', ', '、')
  return [
    `${rule!.split('; ').map(toChinese).join('；')}：${connections ? `${list(connections)} 的` : ''}${
      buckets === 'all buckets' ? '所有桶' : `${connections ? ' ' : ''}${list(buckets!)}`
    }`,
    folders && `目录 ${list(folders)}`,
    except && `例外：${except}`,
  ]
    .filter(Boolean)
    .join('，')
}

/** The Chinese for a sentence from the server, or the sentence itself when there is none. */
export function toChinese(text: string): string {
  rules ??= compile()
  const direct = exact!.get(text)
  if (direct !== undefined) return direct
  if (text.includes('\n')) return text.split('\n').map(toChinese).join('\n')
  const goal = goalInChinese(text)
  if (goal) return goal
  if (RULES.test(text)) return text.split('; ').map(toChinese).join('；')
  // Reasons are often put together from several sentences.
  const sentences = text.split(/(?<=\.) (?=[A-Z"\d])/)
  for (const { match, kinds, zh, broad } of rules) {
    const found = !(broad && sentences.length > 1) && match.exec(text)
    if (!found) continue
    return zh.replace(/\$(\d)/g, (_, n) => {
      const value = found[Number(n)] ?? ''
      const kind = kinds[Number(n) - 1]
      if (kind === '*') return toChinese(value)
      if (kind === ',') return value.split(', ').map(toChinese).join('、')
      return kind === ';' ? value.split('; ').map(toChinese).join('；') : value
    })
  }
  if (sentences.length <= 1) return text
  const parts = sentences.map(toChinese)
  let joined = parts[0] ?? ''
  for (let i = 1; i < parts.length; i++) {
    const prev = joined
    const cur = parts[i]!
    const needSpace =
      prev.length > 0 &&
      cur.length > 0 &&
      !/[\u3000-\u9fff\uff00-\uffef]$/.test(prev) &&
      !/^[\u3000-\u9fff\uff00-\uffef]/.test(cur)
    joined += (needSpace ? ' ' : '') + cur
  }
  return joined
}
