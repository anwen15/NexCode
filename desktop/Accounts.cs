using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace NexCode
{
    sealed partial class Client
    {
        string accountOperation;
        const string AutoAccount = "自动分配 · 项目账号池";
        readonly Dictionary<string, ManagedAccount> assignments = new Dictionary<string, ManagedAccount>();
        bool AccountsOpen { get { return Find<Grid>("AccountShade").Visibility == Visibility.Visible; } }

        void SetupAccounts()
        {
            Button("ManageAccounts").Content = CommandLabel("\uE77B", "账号管理");
            Button("ManageAccounts").Click += delegate { ShowAccounts(true); };
            Button("CloseAccounts").Click += delegate { ShowAccounts(false); };
            Button("OpenCodex").Click += delegate { ShowAccounts(false); Open(true, true, true); };
            Button("LoginAccount").Click += delegate { ChangeAccount("login", null); };
            Button("ImportAccount").Click += delegate { ChangeAccount("status", null); };
            Button("CancelLogin").Click += delegate {
                Button("CancelLogin").IsEnabled = false;
                Write(new { action = "cancelLogin" });
            };
            accounts.SelectionChanged += delegate { UpdateSend(); };
        }

        void ShowAccounts(bool open)
        {
            if (open && (state == null || pending || moving || disconnected)) return;
            Find<Grid>("Workspace").IsEnabled = !open;
            Find<Grid>("AccountShade").Visibility = Show(open);
            if (!open) { input.Focus(); return; }
            Label("AccountSubtitle").Text = live ?
                "账号池仅用于当前项目「" + state.project + "」。停用或退出登录会影响所有项目。" :
                "当前是离线演示。选择受信任的项目进入 Codex 模式后，即可在这里添加和管理账号。";
            Find<StackPanel>("AccountForm").Visibility = Show(live);
            Button("OpenCodex").Visibility = Show(!live);
            if (accountOperation == null) AccountNotice(live ? "登录时请在浏览器中完成授权，密码无需填入 NexCode。" : "演示账号仅用于本地模拟。");
            DrawAccounts();
            if (live) Find<TextBox>("Alias").Focus(); else Button("OpenCodex").Focus();
        }

        void AccountNotice(string message, bool failed = false)
        {
            Label("AccountNotice").Text = message;
            Label("AccountNotice").Foreground = Color(failed ? "#AE3830" : Muted);
        }

        void ChangeAccount(string operation, ManagedAccount account, string evidence = null)
        {
            if (!live || state == null || disconnected || accountOperation != null) return;
            string name = account == null ? Find<TextBox>("Alias").Text.Trim() : account.account;
            if (!System.Text.RegularExpressions.Regex.IsMatch(name, "^[a-z][a-z0-9_-]{0,47}$")) {
                AccountNotice("请先填写有效的本机账号别名。", true);
                return;
            }
            if (account == null && state.managedAccounts.Any(a => a.account == name)) {
                AccountNotice("此别名已登记，请在下方选择对应账号。", true);
                return;
            }
            if (account != null && operation != "status" && operation != "enable" && operation != "refresh") {
                string detail = operation == "resolve" ? "确认原账号操作及相关进程均已停止？将解除占用并停用该账号，待重新核实。" :
                    operation == "remove" ? "移除本机登记？保留账号目录与历史记录。" :
                    operation == "disable" ? "停用账号？已启动的任务可收尾，排队任务及原会话将失效。" :
                    operation == "logout" ? "退出登录？排队任务及原会话将失效。" :
                    "重新登录？排队任务及原会话将失效，即使取消登录也需要重新核对。";
                if (MessageBox.Show(Window, name + "  ·  " + detail, "账号管理", MessageBoxButton.OKCancel,
                    MessageBoxImage.Question, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
            }
            accountOperation = operation;
            Button("CancelLogin").IsEnabled = true;
            AccountNotice(operation == "login" ? "请在浏览器中完成 " + name + " 的授权，最多等待 3 分钟。" :
                operation == "refresh" ? "正在读取 " + name + " 的额度与执行能力…" : "正在核对 " + name + " …");
            DrawAccounts();
            Write(new { action = "account", operation, account = name, instance = state.instance,
                holder = account == null ? null : account.interruptedOperation, evidence,
                accountId = account == null ? null : account.accountId, bindingVersion = account == null ? 0 : account.bindingVersion });
        }

        void DrawAccounts()
        {
            if (!AccountsOpen || state == null) return;
            bool ready = accountOperation == null && !disconnected && !state.archived;
            Find<StackPanel>("AccountForm").IsEnabled = ready;
            Button("CancelLogin").Visibility = Show(accountOperation == "login");
            var list = Find<StackPanel>("AccountList");
            list.Children.Clear();
            if (!live) {
                foreach (string alias in state.accounts) list.Children.Add(Text(alias + "    ·    模拟账号", 15, Muted));
                return;
            }
            if (state.archived) AccountNotice("此项目已归档，请先恢复项目或打开其他项目。");
            var all = state.managedAccounts;
            if (all.Length == 0) list.Children.Add(Text("尚未添加账号。登录后即可在对话和协作中选择。", 14, Muted));
            foreach (var a in all) {
                var row = new StackPanel();
                var heading = new DockPanel();
                bool enabled = a.state == "enabled", idle = a.occupancy == "idle";
                string label = a.occupancy == "uncertain" ? "待核对" : !idle ? "占用中" : enabled ? "已启用" : "已停用";
                var status = Text(label, 13, enabled && idle ? Green : Muted, true);
                DockPanel.SetDock(status, Dock.Right);
                heading.Children.Add(status);
                heading.Children.Add(Text(a.account, 16, Ink, true));
                row.Children.Add(heading);
                string health = a.health == "signed-out" ? "已退出" : a.health == "changed" ? "身份已变化" :
                    a.health != "signed-in" ? "登录状态待核实" : a.identityVerified ? "已核实身份" : "已登录，身份未核实";
                row.Children.Add(Text("Codex   ·   " + health + "   ·   绑定版本 " + a.bindingVersion, 13, Muted));
                if (a.sharedWith.Length > 0) row.Children.Add(Text("共享执行位置   " + String.Join("、", a.sharedWith), 13, Accent));
                if (enabled && a.health == "signed-in") DrawQuota(row, a.quota);
                if (a.poolWeight > 0 || (enabled && a.identityVerified)) PoolControls(row, a, ready);
                var actions = new WrapPanel { Margin = new Thickness(0, 9, 0, 0) };
                Action<string,string,bool> add = (op, caption, available) => {
                    var b = ActionButton(caption, () => ChangeAccount(op,a), "White", Line);
                    b.IsEnabled = ready && available;
                    b.Tag = op + "-" + a.account;
                    b.Margin = new Thickness(0,0,7,4);
                    b.FontSize = 13;
                    actions.Children.Add(b);
                };
                if (a.interruptedOperation != null) {
                    row.Children.Add(Text("账号操作意外中断。请先核实原进程已经退出，填写停止依据，勿填写密码或令牌。", 13, Muted));
                    var evidence = new TextBox { MaxLength = 300, Padding = new Thickness(7), Margin = new Thickness(0,6,0,0) };
                    System.Windows.Automation.AutomationProperties.SetName(evidence, "账号操作停止依据");
                    row.Children.Add(evidence);
                    var confirm = ActionButton("确认已停止", () => ChangeAccount("resolve", a, evidence.Text.Trim()), Tint);
                    confirm.IsEnabled = false;
                    evidence.TextChanged += delegate { confirm.IsEnabled = ready && !String.IsNullOrWhiteSpace(evidence.Text); };
                    actions.Children.Add(confirm);
                } else if (a.health == "signed-out") {
                    add("login","登录",idle);
                    add("remove","移除登记",idle);
                } else {
                    if (enabled && a.health == "signed-in") add("refresh","刷新额度",a.occupancy != "account" && a.occupancy != "uncertain");
                    add("status","检查状态",idle);
                    if (enabled) add("disable","停用",a.occupancy != "account");
                    else add("enable","启用",idle);
                    add("login","重新登录",idle);
                    add("logout","退出登录",idle);
                }
                row.Children.Add(actions);
                var card = Card(row,"#F5F8F7",Line,15,12);
                card.Margin = new Thickness(0,0,0,10);
                list.Children.Add(card);
            }
        }

        static string Duration(long mins)
        {
            if (mins % 1440 == 0) return (mins / 1440) + " 天";
            if (mins % 60 == 0) return (mins / 60) + " 小时";
            return mins + " 分钟";
        }

        static void DrawQuota(StackPanel row, QuotaSnapshot quota)
        {
            if (quota == null) {
                row.Children.Add(Text("暂无额度数据，请刷新。", 13, Muted));
                return;
            }
            const string warning = "#A75811";
            string summary = quota.blocked ? (quota.unavailable ? "额度受限，本次刷新失败" : "额度受限，等待服务确认恢复") :
                quota.unavailable ? "读取失败，额度未知" : quota.expired ? "已到重置时间，请刷新" :
                quota.status == "unknown" ? "未提供窗口数据" : quota.partial ? "部分窗口数据缺失" : "额度快照";
            var heading = Text(summary + "   ·   " + DateTimeOffset.FromUnixTimeMilliseconds(quota.checkedAt).LocalDateTime.ToString("MM-dd HH:mm:ss"),
                13, quota.status == "observed" ? Muted : warning);
            heading.Margin = new Thickness(0, 9, 0, 3);
            row.Children.Add(heading);
            if (quota.unavailable && quota.observedAt.HasValue) row.Children.Add(Text("上次有效观测   " +
                DateTimeOffset.FromUnixTimeMilliseconds(quota.observedAt.Value).LocalDateTime.ToString("MM-dd HH:mm:ss"), 12, Muted));
            foreach (var bucket in quota.buckets) {
                if (bucket.reason != null) {
                    var reason = bucket.reason.StartsWith("workspace_") ? "工作区限制" :
                        bucket.reason == "spend_control" ? "支出限制" : "使用量受限";
                    row.Children.Add(Text(bucket.limitId + "   ·   " + reason, 13, warning));
                }
                foreach (var w in bucket.windows) {
                    var reset = DateTimeOffset.FromUnixTimeSeconds(w.resetsAt).LocalDateTime;
                    bool old = quota.unavailable || reset <= DateTime.Now;
                    double left = 100 - w.usedPercent;
                    var line = new DockPanel { Margin = new Thickness(0,4,0,3) };
                    var percentage = Text((old ? "上次剩余 " : "剩余 ") + left.ToString("0.#") + "%", 13,
                        old ? Muted : left <= 10 ? warning : Accent, true);
                    DockPanel.SetDock(percentage, Dock.Right);
                    line.Children.Add(percentage);
                    line.Children.Add(Text(bucket.limitId + "  ·  " + Duration(w.windowDurationMins) + "  ·  " +
                        reset.ToString("MM-dd HH:mm") + " 重置", 13, Muted));
                    row.Children.Add(line);
                    row.Children.Add(new ProgressBar { Minimum = 0, Maximum = 100, Value = left, Height = 5,
                        Background = Color("#DFEBE8"), Foreground = Color(old ? "#6F9087" : left <= 10 ? "#DA9139" : "#007B67"),
                        BorderThickness = new Thickness(0) });
                    var b = w.balance;
                    if (!old && b != null) row.Children.Add(Text(String.Format(
                        "本机可分配 {0:0.#}%    ·    已预留 {1:0.#}    ·    待核对 {2:0.#} 个百分点",
                        b.available, b.reserved, b.pending), 12, Muted));
                }
            }
            var info = quota.inventory;
            if (info == null) return;
            var detail = new StackPanel();
            detail.Children.Add(Text(info.models == null ? "模型列表暂不可用" : info.models.Length == 0 ? "没有可见模型" :
                String.Join("、", info.models), 13, Muted));
            if (info.servers != null) foreach (var server in info.servers)
                detail.Children.Add(Text(server.name + (server.connected ? "  ·  已连接  ·  " + server.tools + " 个工具" : "  ·  连接未核实"), 13, Muted));
            detail.Children.Add(Text("仅显示账号环境中的发现结果，不会自动授予工具权限。", 12, Muted));
            var title = (info.models == null ? "模型未知" : info.models.Length + " 个模型") + "    ·    " +
                (info.servers == null ? "MCP 未知" : "MCP 已连接 " + info.servers.Count(s=>s.connected) + " / " + info.servers.Length);
            row.Children.Add(new Expander { Header = title, Content = detail, Margin = new Thickness(0,9,0,0),
                FontSize = 13, Foreground = Color(Muted) });
        }

        void PoolControls(StackPanel row, ManagedAccount a, bool ready)
        {
            var controls = new WrapPanel { Margin = new Thickness(0,10,0,0) };
            var weight = new TextBox { Width = 46, MaxLength = 3, Padding = new Thickness(6,4,6,4),
                Margin = new Thickness(8,0,8,0), Text = Math.Max(1,a.poolWeight).ToString(), IsEnabled = ready };
            System.Windows.Automation.AutomationProperties.SetName(weight,"项目账号池权重");
            controls.Children.Add(Text(a.poolWeight > 0 ? "已加入本项目  ·  权重" : "项目账号池  ·  权重", 13, a.poolWeight > 0 ? Green : Muted));
            controls.Children.Add(weight);
            string version = state.poolVersion, owner = state.instance;
            Action<bool> change = remove => {
                int value = 0;
                if (!remove && (!Int32.TryParse(weight.Text,out value) || value < 1 || value > 100)) {
                    AccountNotice("权重应为 1 到 100 的整数，余量相同时优先分配给相对负载较低的账号。",true);
                    return;
                }
                string prompt = remove ? "移出本项目账号池？不再自动向此账号派发或追加输入。已运行的任务继续收尾，固定账号任务不受影响。" :
                    a.poolWeight > 0 ? "将本项目中的权重改为 " + value + "？已有任务不会自动迁移。" :
                    "授权此账号参与本项目后续的自动分配？它将能在只读任务中访问项目文件、任务内容及直接上游报告。";
                if (MessageBox.Show(Window,project + "\n" + a.account + "\n\n" + prompt,"项目账号池",
                    MessageBoxButton.OKCancel,MessageBoxImage.Question,MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
                if (accountOperation != null || disconnected) return;
                accountOperation = "pool";
                AccountNotice("正在更新项目授权…");
                DrawAccounts();
                Write(new { action="account", operation="pool", a.account, a.accountId, a.bindingVersion,
                    poolVersion=version, weight=value, instance=owner });
            };
            var save = ActionButton(a.poolWeight > 0 ? "更新权重" : "加入项目池",()=>change(false),Tint);
            save.IsEnabled = ready && a.identityVerified;
            save.Tag = "pool-" + a.account;
            controls.Children.Add(save);
            if (a.poolWeight > 0) {
                var remove = ActionButton("移出项目池",()=>change(true));
                remove.IsEnabled = ready;
                controls.Children.Add(remove);
            }
            row.Children.Add(controls);
        }

        ManagedAccount PoolChoice()
        {
            var pool = state.managedAccounts.Where(a=>a.poolWeight>0).ToArray();
            if (pool.Length == 0) return null;
            var slots = pool.Where(a=>a.quota != null).SelectMany(a=>a.quota.buckets)
                .Where(b=>b.limitId=="codex").SelectMany(b=>b.windows).GroupBy(w=>w.type)
                .Select(group=>new LimitWindow { type=group.Key,
                    windowDurationMins=group.Select(w=>w.windowDurationMins).Distinct().Count()==1 ? group.First().windowDurationMins : 0 }).ToArray();
            return new ManagedAccount { account=AutoAccount, accountId=state.poolVersion,
                quota=new QuotaSnapshot { buckets=new [] {new LimitBucket {limitId="codex",windows=slots}} } };
        }

        ManagedAccount Available(string name)
        {
            return live && state != null && state.accounts.Contains(name) ?
                state.managedAccounts.FirstOrDefault(a => a.account == name) : null;
        }

        void UpdateAccounts()
        {
            Button("ManageAccounts").IsEnabled = !disconnected;
            var previous = accounts.SelectedItem as string;
            if (accounts.ItemsSource == null || !accounts.Items.Cast<string>().SequenceEqual(state.accounts)) {
                accounts.ItemsSource = state.accounts;
                if (previous != null && state.accounts.Contains(previous)) accounts.SelectedItem = previous;
                else if (previous == null && state.accounts.Length > 0 && input.Text.Length == 0) accounts.SelectedIndex = 0;
            }
            if (live) foreach (var task in PlanTasks) {
                ManagedAccount saved;
                if (!assignments.TryGetValue(task.id, out saved)) assignments[task.id] = Available(task.account);
                else if (saved != null) {
                    var current = saved.account == AutoAccount ? PoolChoice() : Available(saved.account);
                    if (current == null || current.accountId != saved.accountId || current.bindingVersion != saved.bindingVersion) {
                        assignments[task.id] = null;
                        budgets.Remove(task.id);
                    } else assignments[task.id] = current;
                }
            }
            DrawAccounts();
        }

        ComboBox TaskAccount(Work task, WrapPanel editor)
        {
            var pool = task.coordinator ? null : PoolChoice();
            var choices = pool == null ? state.accounts : state.accounts.Concat(new [] { AutoAccount }).ToArray();
            var select = new ComboBox { ItemsSource = choices, MinWidth = 130, MaxWidth = 235, Padding = new Thickness(6,4,6,4),
                HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0,8,0,2), Tag = task.id };
            System.Windows.Automation.AutomationProperties.SetName(select, Name(task) + " 执行账号");
            var saved = assignments[task.id];
            if (saved != null) select.SelectedItem = saved.account;
            BudgetEditor(editor,task.id,saved);
            select.SelectionChanged += delegate {
                assignments[task.id] = (select.SelectedItem as string) == AutoAccount ? pool : Available(select.SelectedItem as string);
                budgets.Remove(task.id);
                BudgetEditor(editor,task.id,assignments[task.id]);
                UpdateSend();
            };
            return select;
        }
    }
}
