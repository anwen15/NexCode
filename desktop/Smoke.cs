using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using NexCode;

class Smoke
{
    static Client client;

    static void Check(bool ok, string detail)
    {
        if (!ok) throw new Exception(detail);
    }

    static void Wait(Func<bool> ready, int timeout = 8000, [System.Runtime.CompilerServices.CallerLineNumber] int line = 0)
    {
        var time = Stopwatch.StartNew();
        do {
            var frame = new DispatcherFrame();
            Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(() => frame.Continue = false));
            Dispatcher.PushFrame(frame);
            if (ready()) return;
            Thread.Sleep(20);
        } while (time.ElapsedMilliseconds < timeout);
        throw new Exception("Timeout in Smoke.cs at line " + line + " " + client.Find<TextBlock>("Error").Text);
    }

    static void Click(Button button)
    {
        Check(button.IsEnabled, button.Name + " disabled");
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }

    static Button Node(DependencyObject parent, string tag)
    {
        var b = parent as Button;
        if (b != null && (string)b.Tag == tag) return b;
        for (int i = 0; i < VisualTreeHelper.GetChildrenCount(parent); i++) {
            var result = Node(VisualTreeHelper.GetChild(parent, i), tag);
            if (result != null) return result;
        }
        return null;
    }

    static bool Lit(DependencyObject panel, string task, string status)
    {
        var worker = Node(panel, "agent-worker:" + task);
        var context = Node(panel, "context-worker:" + task);
        return worker != null && context != null &&
            System.Windows.Automation.AutomationProperties.GetItemStatus(worker) == status &&
            System.Windows.Automation.AutomationProperties.GetItemStatus(context) == status;
    }

    static void CheckColumns(StackPanel panel)
    {
        foreach (string task in new[] { "architecture", "testing", "lead" }) {
            var context = Node(panel, "context-worker:" + task);
            var worker = Node(panel, "agent-worker:" + task);
            var a = context.TranslatePoint(new Point(context.ActualWidth / 2, context.ActualHeight), panel);
            var b = worker.TranslatePoint(new Point(worker.ActualWidth / 2, 0), panel);
            Check(Math.Abs(a.X - b.X) <= 1 && a.Y < b.Y, "context directly above " + task);
        }
    }

    static void Capture(string name = "desktop-preview", FrameworkElement surface = null)
    {
        var settled = Stopwatch.StartNew();
        Wait(() => settled.ElapsedMilliseconds > 280);
        var view = surface ?? (FrameworkElement)client.Window.Content;
        var image = new RenderTargetBitmap((int)view.ActualWidth, (int)view.ActualHeight, 96, 96, PixelFormats.Pbgra32);
        image.Render(view);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(image));
        using (var file = File.Create("dist/" + name + ".png")) encoder.Save(file);
    }

    [STAThread]
    public static int Main(string[] args)
    {
        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        try {
            client = new Client(args[0], Environment.CurrentDirectory, false, null, args[1]);
            client.Window.ShowInTaskbar = false;
            client.Window.ShowActivated = false;
            client.Window.WindowStartupLocation = WindowStartupLocation.Manual;
            client.Window.Left = -6000;
            client.Window.Show();
            Wait(() => client.state != null && client.state.session != null);
            var first = client.state.session;
            Check(client.Window.Title.StartsWith("NexCode") && client.state.project == "NexCode", "desktop identity");
            Check(first.tasks.Length == 3 && first.status == "completed", "demo");
            bool editorOpened=false;
            Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle,new Action(()=>{
                var editor=client.Window.OwnedWindows.OfType<Window>().FirstOrDefault(w=>w.Title.StartsWith("项目记忆"));
                if (editor==null) return;
                var form=editor.Content as StackPanel;
                editorOpened=form!=null && form.Children.OfType<TextBox>().Count()==2 &&
                    form.Children.OfType<ComboBox>().Single().SelectedIndex==0;
                editor.Close();
            }));
            Click(client.Find<Button>("ProjectMemory"));
            Check(editorOpened && client.state.projectRules.Length==0,"memory editor does not share drafts");
            var peer = new Client(args[0], Environment.CurrentDirectory, false, null, args[1]);
            peer.Window.ShowInTaskbar = false;
            peer.Window.ShowActivated = false;
            peer.Window.WindowStartupLocation = WindowStartupLocation.Manual;
            peer.Window.Left = -6000;
            peer.Window.Show();
            Wait(() => peer.state != null);
            Check(peer.state.instance == client.state.instance && peer.state.session.id == first.id, "shared host");
            peer.Window.Close();
            var panel = client.Find<StackPanel>("Panel");
            Check(first.cluster.roles.Length == 4 && first.cluster.activeCount == 0, "static root, three stopped workers");
            var testing = first.cluster.roles.Single(r => r.taskId == "testing").history.Single();
            Check(testing.agentId == peer.state.session.cluster.roles.Single(r => r.taskId == "testing").history.Single().agentId,
                "same instance across windows");
            string target = client.Find<TextBlock>("Target").Text;
            Click(Node(panel, "context-worker:lead"));
            Wait(() => Node(panel, "agent-worker:lead") != null);
            Check(!panel.Children.OfType<TextBox>().Any() && !client.Find<TextBlock>("PanelStatus").IsVisible,
                "cluster shows only the topology");
            Check(Lit(panel, "lead", ""), "selection alone never indicates activity");
            Capture();
            CheckColumns(panel);
            var roles = first.cluster.roles.Where(r => r.kind == "worker").ToArray();
            var expert = client.Find<Button>("Expert");
            var panes = client.Find<StackPanel>("Panes");
            var composer = client.Find<TextBox>("Input");
            composer.Text = "主会话草稿";
            Click(expert);
            Wait(() => panes.Children.Count == 1 && Node(panes, "pane-root") != null);
            Check(Grid.GetRow(client.Find<Border>("PanelFrame")) == 1, "expert cluster above conversations");
            Capture("desktop-expert-start");
            CheckColumns(panel);
            roles[0].state = roles[1].state = "active";
            Click(Node(panel, "agent-worker:architecture"));
            Wait(() => Lit(panel, "architecture", "执行中") && Lit(panel, "testing", "执行中") && Lit(panel, "lead", ""));
            Click(Node(panel, "context-worker:testing"));
            Click(Node(panel, "agent-worker:testing"));
            Wait(() => panes.Children.Count == 3 && Node(panes.Children[2], "pane-testing") != null);
            Check(composer.IsReadOnly && composer.Text == "", "new pane selects a read-only worker once");
            var paneTarget = client.Find<TextBlock>("Target").Text;
            client.MovePane(2, 0);
            Wait(() => Node(panes.Children[0], "pane-testing") != null);
            Check(client.Find<TextBlock>("Target").Text == paneTarget, "moving panes keeps target");
            Click(client.Find<Button>("Motion"));
            Check(Lit(panel, "testing", "执行中"), "pausing animation preserves live state");
            Click(client.Find<Button>("Motion"));
            client.Window.Width = client.Window.MinWidth;
            client.Window.Height = client.Window.MinHeight;
            Wait(() => client.Find<ScrollViewer>("ExpertScroll").ScrollableWidth > 0);
            Capture("desktop-expert-compact");
            CheckColumns(panel);
            client.Window.Width = 1440;
            client.Window.Height = 900;
            Click(Node(panes, "close-pane-root"));
            Click(Node(panes, "close-pane-architecture"));
            Click(Node(panes, "close-pane-testing"));
            Check(panes.Children.Count == 0 && !composer.IsVisible && !client.Find<Button>("Send").IsEnabled,
                "closing last pane disables composer");
            Click(client.Find<Button>("Reopen"));
            Check(composer.Text == "主会话草稿" && panes.Children.Count == 1, "reopen coordinator draft");
            Click(expert);
            Wait(() => client.Find<ScrollViewer>("ChatScroll").IsVisible && panes.Children.Count == 0);
            Check(client.state.session == first && first.messages.Length == 0, "layout never dispatches work");
            composer.Clear();
            roles[0].state = "uncertain";
            roles[1].state = "stopped";
            Click(Node(panel, "agent-worker:testing"));
            Wait(() => Lit(panel, "architecture", "") && Lit(panel, "testing", ""));
            roles[0].state = "stopped";
            var thread = client.Find<StackPanel>("Thread");
            var progress = Node(thread, "progress");
            var review = Node(thread, "review");
            Click(progress);
            Wait(() => !review.IsVisible);
            Click(progress);
            Wait(() => review.IsVisible);
            var width = client.Window.Width;
            var height = client.Window.Height;
            client.Window.Width = 1024;
            client.Window.Height = 768;
            Click(review);
            Wait(() => Lit(panel, "architecture", "回顾中"));
            Capture("desktop-review");
            Wait(() => Lit(panel, "testing", "回顾中"));
            client.Window.Width = client.Window.MinWidth;
            client.Window.Height = client.Window.MinHeight;
            Capture("desktop-compact");
            Wait(() => Lit(panel, "lead", "回顾中"));
            Click(review);
            Wait(() => Lit(panel, "lead", ""));
            Check(client.state.session == first && client.state.busy == null, "review is local only");
            client.Window.Width = width;
            client.Window.Height = height;
            var input = client.Find<TextBox>("Input");
            Click(Node(thread, "suggest-解释汇总依据"));
            Check(input.Text == "解释汇总依据" && first.messages.Length == 0, "suggestion only drafts");
            Click(Node(thread, "task-testing"));
            Check(panel.Children.OfType<TextBox>().Any(t => t.Text.Contains("testing (beta)")), "task row opens report");
            Click(client.Find<Button>("Cluster"));
            Wait(() => Node(panel, "agent-worker:testing") != null);
            Click(Node(panel, "agent-worker:testing"));
            Check(client.Find<TextBlock>("Target").Text == target, "selection never retargets input");
            Array.Reverse(first.cluster.roles, 1, 2);
            Array.Reverse(first.tasks, 1, 2);
            Click(client.Find<Button>("Tasks"));
            Check(panel.Children.OfType<TextBox>().Any(t => t.Text.Contains("testing (beta)")), "report details");
            Check(panel.Children.OfType<TextBox>().Any(t => t.Text.Contains(testing.agentId)), "instance history");
            Array.Reverse(first.cluster.roles, 1, 2);
            Array.Reverse(first.tasks, 1, 2);
            input.Text = "保留这份草稿";
            Click(client.Find<Button>("NewChat"));
            Check(input.Text == "", "isolated drafts");
            client.Find<ComboBox>("Accounts").SelectedIndex = 1;
            input.Text = "中文测试";
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.sessions.Length == 2 && client.state.busy == null);
            Check(client.state.session.account == "beta" && client.state.session.messages.Last().text.Contains("中文测试"), "chat");
            var history = client.Find<StackPanel>("History");
            Wait(() => Node(history, "session-" + first.id) != null);
            Click(Node(history, "session-" + first.id));
            Wait(() => client.state.session.id == first.id);
            Check(input.Text == "保留这份草稿", "restore draft");
            Click(Node(history, "worker-testing"));
            Check(input.Text == "" && input.IsReadOnly && !client.Find<Button>("Intervene").IsEnabled, "finished worker is read-only");
            Click(client.Find<Button>("BackToWorkspace"));
            Check(input.Text == "保留这份草稿", "worker view isolates parent draft");
            Click(client.Find<Button>("Tasks"));
            Check(panel.Children.OfType<TextBox>().Any(t => t.Text.Contains(testing.agentId)), "restore selected role");
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.session.messages.Length == 2 && client.state.busy == null);
            Click(client.Find<Button>("NewRun"));
            input.Text = "新协作";
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.sessions.Length == 3);
            var lastId = client.state.session.id;
            var owner = client.state.instance;
            Wait(() => client.state.session.tasks[1].canSteer);
            Click(expert);
            Click(Node(history, "worker-testing"));
            var intervene = client.Find<Button>("Intervene");
            Check(input.IsReadOnly && intervene.IsEnabled, "worker defaults to observation");
            Click(intervene);
            input.Text = "请补充并发边界测试";
            client.MovePane(1, 0);
            Check(!input.IsReadOnly && input.Text == "请补充并发边界测试", "move preserves active intervention");
            client.MovePane(0, 1);
            Click(Node(panes, "close-pane-testing"));
            Check(input.Text == "" && !intervene.IsVisible, "close worker returns to main");
            Click(Node(panel, "context-worker:testing"));
            Check(input.Text == "请补充并发边界测试" && input.IsReadOnly, "closed draft restored without intervention");
            Click(Node(history, "worker-architecture"));
            Check(input.IsReadOnly && input.Text == "", "switching worker exits intervention");
            Click(Node(history, "worker-testing"));
            Check(input.Text == "请补充并发边界测试" && input.IsReadOnly, "worker draft restored safely");
            Capture("desktop-expert");
            client.Window.Height = client.Window.MinHeight;
            var mainScroll = client.Find<ScrollViewer>("ChatScroll");
            Wait(() => mainScroll.ScrollableHeight > 0 && mainScroll.VerticalOffset == 0);
            Click(intervene);
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.session.tasks[1].messages.Any(m => m.delivery == "steered"));
            Wait(() => {
                var workerScroll = ((DockPanel)((Border)panes.Children[1]).Child).Children.OfType<ScrollViewer>().Single();
                return workerScroll.ScrollableHeight > 0 && workerScroll.ScrollableHeight - workerScroll.VerticalOffset < 8;
            });
            Check(mainScroll.VerticalOffset == 0, "worker send should not scroll coordinator");
            client.Window.Height = 900;
            Check(client.state.session.tasks[0].messages.Length == 0 && client.state.session.messages.Length == 0, "only selected worker receives input");
            Click(expert);
            Capture("desktop-worker");
            client.Window.Close();
            client = new Client(args[0], Environment.CurrentDirectory, false, null, args[1]);
            client.Window.ShowInTaskbar = false;
            client.Window.ShowActivated = false;
            client.Window.WindowStartupLocation = WindowStartupLocation.Manual;
            client.Window.Left = -6000;
            client.Window.Show();
            Wait(() => client.state != null && client.state.busy == null, 35000);
            Check(client.state.instance == owner && client.state.session.id == lastId, "reconnect to original run");
            Check(client.state.session.tasks[2].inputs.Length == 2, "handoff");
            Check(client.state.session.tasks[1].output.Contains("请补充并发边界测试"), "intervention retained on reconnect");
            Click(client.Find<Button>("ManageAccounts"));
            Check(client.Find<Button>("OpenCodex").IsVisible && !client.Find<Button>("LoginAccount").IsVisible, "offline accounts isolated");
            Click(client.Find<Button>("CloseAccounts"));
            Click(client.Find<Button>("NewRun"));
            thread = client.Find<StackPanel>("Thread");
            Wait(() => Node(thread,"autonomous") != null);
            Click(Node(thread,"autonomous"));
            var approveMode=thread.Children.OfType<CheckBox>().Single(b=>(string)b.Tag=="require-review");
            approveMode.IsChecked=true;
            approveMode.RaiseEvent(new RoutedEventArgs(CheckBox.ClickEvent));
            var fallback=thread.Children.OfType<CheckBox>().Single(b=>(string)b.Tag=="auto-handoff");
            Check(fallback.IsChecked==false,"handoff requires opt-in");
            fallback.IsChecked=true;
            fallback.RaiseEvent(new RoutedEventArgs(CheckBox.ClickEvent));
            client.Find<TextBox>("Input").Text = "核查实现与测试是否一致，列出依据";
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.session != null && client.state.session.autonomous);
            Wait(() => Node(thread,"approve-batch")!=null,15000);
            Check(client.state.session.inbox.Any(m=>m.state=="answered" && m.by=="coordinator"),"coordinator answered worker");
            Check(client.state.session.tasks.Single(t=>t.id=="verify").dispatchId==null,"approval blocks execution");
            Node(thread,"approve-batch").BringIntoView();
            Capture("desktop-inbox");
            Click(Node(thread,"approve-batch"));
            Wait(() => client.state.session.status == "completed",15000);
            var run = client.state.session;
            Check(run.planVersion == 3 && run.finalId == "coord-2" && run.tasks.Length == 7, "two batches, question and final decision");
            Check(run.candidate!=null && client.state.projectRules.Length==0,"memory candidate not activated");
            Check(run.tasks.Single(t=>t.id=="coverage").handoff.state=="confirmed" &&
                run.tasks.Single(t=>t.id=="coord-1").handoff.epoch==2 && run.account=="standby-lead","worker and lead replacement");
            Check(run.cluster.roles.Single(r=>r.taskId=="coverage").history.Length==2,"one logical branch, two instances");
            Click(Node(thread,"task-coverage"));
            Wait(()=>client.Find<StackPanel>("Panel").Children.OfType<TextBox>().Any(b=>b.Text.Contains("已接替")));
            Capture("desktop-handoff");
            Click(client.Find<Button>("Cluster"));
            Check(run.tasks.Last().evidence.Length == 3 && run.tasks.Single(t => t.id=="verify").inputs.Length == 2, "dynamic report handoff");
            panel = client.Find<StackPanel>("Panel");
            if (!panel.IsVisible) Click(client.Find<Button>("Cluster"));
            Wait(() => Node(panel,"agent-worker:verify") != null);
            Check(Node(panel,"agent-worker:coord-0")==null, "single coordinator root");
            Check(run.tasks.Single(t=>t.id=="verify").context.generation==2 &&
                Node(panel,"context-worker:verify").ToolTip.ToString().Contains("从快照 v1 恢复"),"restored context metadata");
            Capture("desktop-dynamic");
            Click(Node(thread,"task-verify"));
            Wait(() => panel.Children.OfType<TextBox>().Any(b=>b.Text.Contains("从快照 v1 恢复")));
            Capture("desktop-memory");
            Click(Node(thread,"task-coord-1"));
            Wait(() => panel.Children.OfType<TextBox>().Any(b=>b.Text.Contains("交叉验证")));
            Click(client.Find<Button>("NewRun"));
            Wait(() => Node(thread,"autonomous")!=null);
            Click(Node(thread,"autonomous"));
            var development=thread.Children.OfType<CheckBox>().Single(b=>(string)b.Tag=="development");
            Check(development.IsChecked==false,"file changes require opt-in");
            development.IsChecked=true;
            development.RaiseEvent(new RoutedEventArgs(CheckBox.ClickEvent));
            client.Find<TextBox>("Input").Text="并行修改两个样例文件并独立复核";
            Click(client.Find<Button>("Send"));
            Wait(()=>client.state.session!=null && client.state.session.changes!=null && client.state.session.changes.ready,35000);
            Wait(()=>Node(thread,"changes-main")!=null);
            Check(client.state.session.changes.demo && client.state.session.changes.targets[0].patch.Contains("NexCode sample"),"isolated sample changes");
            Node(thread,"changes-main").BringIntoView();
            Capture("desktop-changes");
            Click(Node(thread,"task-review-1"));
            Wait(()=>Node(panel,"dependency-write-1")!=null);
            Click(Node(panel,"dependency-write-1"));
            Wait(()=>Node(panel,"dependency-review-2")!=null);
            Check(Node(thread,"task-write-1").Background.ToString().EndsWith("E6F5EF"),"graph and list selection");
            foreach (var operation in new [] {"cancel","merged","cleaned"}) {
                Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle,new Action(()=>{
                    var dialog=client.Window.OwnedWindows.OfType<Window>().Single(w=>w.Title.StartsWith("差异与审批"));
                    var layout=(DockPanel)dialog.Content;
                    var body=layout.Children.OfType<DockPanel>().Single();
                    var content=body.Children.OfType<TextBox>().Single().Text;
                    Check(content.Contains("NexCode sample") && content.Contains("PASS") &&
                        body.Children.OfType<TextBlock>().Any(b=>b.Text.Contains("git diff --check")),"candidate and reviews");
                    if (operation=="cancel") {
                        Capture("desktop-approval",layout);
                        dialog.Width=840;
                        dialog.Height=590;
                        body.LayoutTransform=new ScaleTransform(2,2);
                        dialog.UpdateLayout();
                        Capture("desktop-approval-compact",layout);
                    }
                    var apply=Node(layout,"apply-change");
                    var point=apply.TranslatePoint(new Point(apply.ActualWidth,apply.ActualHeight),layout);
                    Check(point.X<=layout.ActualWidth && point.Y<=layout.ActualHeight && apply.Focusable &&
                        apply.IsTabStop && apply.IsEnabled,"approval button visible and keyboard accessible");
                    Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle,new Action(()=>{
                        var confirmation=dialog.OwnedWindows.OfType<Window>().Single();
                        if (operation=="cancel") confirmation.Close();
                        else Click(Node(confirmation,"confirm-change"));
                    }));
                    Click(apply);
                    if (operation=="cancel") dialog.Close();
                }));
                Click(Node(thread,"changes-main"));
                Wait(()=>client.state.session.changes.targets[0].state==(operation=="cancel" ? "review" : operation),20000);
            }
            Check(client.state.session.changes.items.All(i=>!Directory.Exists(i.path)),"only merged sample trees cleaned");
            client.Window.Close();
            client = new Client(args[0], Environment.CurrentDirectory, true, null, args[1]);
            client.Window.ShowInTaskbar = false;
            client.Window.ShowActivated = false;
            client.Window.WindowStartupLocation = WindowStartupLocation.Manual;
            client.Window.Left = -6000;
            client.Window.Show();
            Wait(() => client.state != null);
            Check(client.state.live && client.state.accounts.Length == 0 && client.state.sessions.Length == 0, "no automatic real submission");
            Click(client.Find<Button>("ManageAccounts"));
            client.Find<TextBox>("Alias").Text = "BAD NAME";
            Click(client.Find<Button>("LoginAccount"));
            Check(client.Find<TextBlock>("AccountNotice").Text.Contains("别名"), "account form validation");
            client.Find<TextBox>("Alias").Clear();
            Click(client.Find<Button>("CloseAccounts"));
            // Fixture for presentation only. Never perform authentication or model calls.
            client.state.accounts = new [] { "work", "personal" };
            client.state.poolVersion = "smoke-version";
            client.state.managedAccounts = client.state.accounts.Select(name => new ManagedAccount {
                account = name, accountId = name, agent = "codex", state = "enabled", health = "signed-in",
                identityVerified = true, occupancy = "idle", sharedWith = new string[0], bindingVersion = 1, poolWeight = name=="work" ? 2 : 1,
                quota = new QuotaSnapshot {
                    status = name == "work" ? "observed" : "unavailable", unavailable = name != "work",
                    checkedAt = DateTimeOffset.Now.ToUnixTimeMilliseconds(),
                    buckets = name != "work" ? new LimitBucket[0] : new [] {
                        new LimitBucket { limitId = "codex", windows = new [] {
                            new LimitWindow { type = "primary", usedPercent = 32, windowDurationMins = 300, resetsAt = DateTimeOffset.Now.AddHours(3).ToUnixTimeSeconds(),
                                balance = new Balance { available=55, pending=4, reserved=9 } },
                            new LimitWindow { type = "secondary", usedPercent = 53, windowDurationMins = 10080, resetsAt = DateTimeOffset.Now.AddDays(4).ToUnixTimeSeconds(),
                                balance = new Balance { available=41, pending=1, reserved=5 } }
                        }}
                    },
                    inventory = new Inventory { models = new [] { "example-model" }, servers = new ServiceInfo[0] }
                }
            }).ToArray();
            Click(client.Find<Button>("ManageAccounts"));
            Wait(() => Node(client.Find<StackPanel>("AccountList"), "disable-work") != null);
            Check(Node(client.Find<StackPanel>("AccountList"), "refresh-work").IsEnabled, "account quota refresh");
            Check(Node(client.Find<StackPanel>("AccountList"), "pool-work").IsEnabled, "project pool weight control");
            var card = (StackPanel)((Border)client.Find<StackPanel>("AccountList").Children[0]).Child;
            Check(card.Children.OfType<ProgressBar>().Select(b=>b.Value).SequenceEqual(new double[] {68,47}), "separate quota windows");
            Capture("desktop-accounts");
            Click(client.Find<Button>("CloseAccounts"));
            Click(client.Find<Button>("NewRun"));
            var choices = client.Find<StackPanel>("Thread").Children.OfType<Border>().Select(b => b.Child as StackPanel)
                .Where(s => s != null).SelectMany(s => s.Children.OfType<ComboBox>()).ToArray();
            Check(choices.Length == 3, "one account selector per task");
            client.Find<TextBox>("Input").Text = "检查项目架构和测试覆盖，汇总需要优先处理的问题。";
            Check(!client.Find<Button>("Send").IsEnabled, "unassigned tasks cannot start");
            foreach (var select in choices) select.SelectedIndex = 0;
            Check(choices.All(c=>c.Items.Count==3), "project pool available alongside fixed accounts");
            choices[1].SelectedIndex=2;
            Check(((string)choices[1].SelectedItem).Contains("自动分配"), "per-task auto selection");
            var fields = ((StackPanel)choices[0].Parent).Children.OfType<WrapPanel>().Single()
                .Children.OfType<StackPanel>().SelectMany(s=>s.Children.OfType<TextBox>()).ToArray();
            Check(fields.Length==3, "two independent window budgets and one safety margin");
            fields[0].Text="12";
            fields[1].Text="4";
            fields[2].Text="3";
            Capture("desktop-budget");
            client.state.poolVersion = "changed";
            Click(client.Find<Button>("NewChat"));
            Click(client.Find<Button>("NewRun"));
            Check(!client.Find<Button>("Send").IsEnabled, "a changed pool requires reconfirmation");
            var current = client.Find<StackPanel>("Thread").Children.OfType<Border>().Select(b => b.Child as StackPanel)
                .Where(s => s != null).SelectMany(s => s.Children.OfType<ComboBox>()).ToArray();
            current[1].SelectedIndex=2;
            client.state.managedAccounts[0].quota.unavailable = true;
            Click(client.Find<Button>("NewChat"));
            Click(client.Find<Button>("NewRun"));
            var budgetCard = client.Find<StackPanel>("Thread").Children.OfType<Border>().Select(b => b.Child as StackPanel)
                .First(s => s != null && s.Children.OfType<ComboBox>().Any());
            var draft = budgetCard.Children.OfType<WrapPanel>().Single().Children.OfType<StackPanel>()
                .SelectMany(s=>s.Children.OfType<TextBox>()).Select(box=>box.Text);
            Check(draft.SequenceEqual(new [] {"12","4","3"}), "quota refresh failure preserves user budget");
            Check(client.Find<Button>("Send").IsEnabled, "confirmed account selection");
            Click(Node(client.Find<StackPanel>("Thread"),"autonomous"));
            var dynamicChoices = client.Find<StackPanel>("Thread").Children.OfType<Border>().Select(b => b.Child as StackPanel)
                .Where(s => s != null).SelectMany(s => s.Children.OfType<ComboBox>()).ToArray();
            Check(dynamicChoices.Length==2 && dynamicChoices[0].Items.Count==2 && dynamicChoices[1].Items.Count==3,
                "coordinator fixed, workers may use pool");
            Check(!client.Find<Button>("Send").IsEnabled,"explicit autonomous bindings required");
            dynamicChoices[0].SelectedIndex=0;
            dynamicChoices[1].SelectedIndex=2;
            Check(client.Find<Button>("Send").IsEnabled,"autonomous bindings selected");
            Click(client.Find<Button>("NewChat"));
            Check(client.Find<ComboBox>("Accounts").Items.Count == 2, "account choices independent of example aliases");
            Console.WriteLine("WPF smoke passed: shared host, tree, expert panes, contexts, report, review, suggestions, chat, drafts, follow-up, worker steering, close and reconnect.");
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error);
            return 1;
        } finally {
            if (client != null) client.Window.Close();
            app.Shutdown();
        }
    }
}
