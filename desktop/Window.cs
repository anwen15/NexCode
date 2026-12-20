using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using System.Windows.Threading;
using Path = System.IO.Path;

[assembly: AssemblyTitle("NexCode")]
[assembly: AssemblyProduct("NexCode")]

namespace NexCode
{
    sealed partial class Client
    {
        [STAThread]
        public static void Main(string[] args)
        {
            var app = new Application();
            try {
                string home = AppDomain.CurrentDomain.BaseDirectory;
                string cwd = Environment.CurrentDirectory;
                string root = Path.GetFullPath(Path.Combine(home, "..", ".."));
                if (cwd.TrimEnd('\\') == home.TrimEnd('\\') && File.Exists(Path.Combine(root, "src", "desktop.js"))) cwd = root;
                int index = Array.IndexOf(args, "--plan");
                var client = new Client(home, cwd, args.Contains("--live"), index >= 0 ? args[index + 1] : null);
                client.showAccountsOnStart = args.Contains("--accounts");
                client.showPlanOnStart = args.Contains("--review-plan");
                app.Run(client.Window);
            } catch (Exception error) {
                MessageBox.Show(error.Message, "NexCode", MessageBoxButton.OK, MessageBoxImage.Error);
            }
        }

        readonly string project, home, plan;
        readonly bool live;
        readonly Runtime runtime;
        readonly Dictionary<string, string> drafts = new Dictionary<string, string>();
        readonly Dictionary<string, double> offsets = new Dictionary<string, double>();
        readonly TextBox input;
        readonly StackPanel thread, panel;
        readonly ScrollViewer scroll;
        readonly ComboBox accounts;
        internal readonly Window Window;
        internal State state;
        string route = "", drawer = "cluster";
        string workerId, workerDispatch;
        bool intervening, folderClosed, workspaceClosed;
        string ViewKey { get { return workerId == null ? route : route + "/" + workerId + "/" + workerDispatch; } }
        Work Worker { get { return workerId == null || Active == null || Active.tasks == null ? null :
            Active.tasks.FirstOrDefault(t => t.id == workerId && t.dispatchId == workerDispatch); } }
        readonly Dictionary<string, string> selections = new Dictionary<string, string>();
        bool pending, disconnected, hideNav, moving;
        bool showAccountsOnStart, showPlanOnStart;
        const string Ink = "#203539", Muted = "#5E7377", Accent = "#007B67", Line = "#DFEBE8", Tint = "#E6F5EF", Green = "#087954";
        readonly Dictionary<string, Button> rows = new Dictionary<string, Button>();
        readonly DispatcherTimer review = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        readonly Stopwatch flowTime = new Stopwatch();
        Button reviewButton;
        TextBlock reviewCaption;
        Work[] reviewSteps;
        int reviewIndex;
        bool collapsed;

        internal T Find<T>(string name) where T : class { return (T)Window.FindName(name); }
        Button Button(string id) { return Find<Button>(id); }
        TextBlock Label(string id) { return Find<TextBlock>(id); }
        static Brush Color(string hex) { return (Brush)new BrushConverter().ConvertFromString(hex); }
        static Visibility Show(bool yes) { return yes ? Visibility.Visible : Visibility.Collapsed; }

        internal Client(string home, string project, bool live, string plan, string testHome = null)
        {
            this.home = home;
            this.project = project;
            this.live = live;
            this.plan = plan;
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("NexCode.Window.xaml"))
                Window = (Window)XamlReader.Load(stream);
            Window.Width = Math.Min(Window.Width, SystemParameters.WorkArea.Width);
            Window.Height = Math.Min(Window.Height, SystemParameters.WorkArea.Height);
            Window.Title = "NexCode  ·  " + (live ? "Codex" : "离线演示");
            input = Find<TextBox>("Input");
            accounts = Find<ComboBox>("Accounts");
            thread = Find<StackPanel>("Thread");
            panel = Find<StackPanel>("Panel");
            scroll = Find<ScrollViewer>("ChatScroll");
            Button("NewChat").Content = CommandLabel("\uE710", "新建对话", "Ctrl N");
            Button("NewRun").Content = CommandLabel("\uE716", "新建协作");
            Button("Search").Content = CommandLabel("\uE721", "搜索对话", "Ctrl K");
            Button("OpenProject").Content = CommandLabel("\uE8E5", "打开其他项目");
            Button("ProjectMemory").Content = CommandLabel("\uE82D", "项目记忆");
            Button("ProjectMemory").Click += delegate { ShowProjectMemory(); };
            Button("Mode").Content = CommandLabel("\uE8AB", live ? "打开离线演示" : "打开 Codex 模式");
            Button("Cluster").Content = CommandLabel("\uE716", "agent集群");
            Button("Tasks").Content = CommandLabel("\uE9D5", "查看任务");
            SetupExpert();
            SetupAccounts();
            review.Tick += AdvanceReview;
            Button("Mode").Click += delegate { Open(!live, !live); };
            Button("OpenProject").Click += delegate { Open(live, true); };
            Button("ArchiveProject").Click += delegate {
                if (state == null || pending || moving || disconnected) return;
                string action = state.archived ? "restore" : "archive";
                int version = state.policyVersion;
                string message = state.archived ? "恢复该项目，允许提交新任务？不会重放原来的指令。" :
                    "归档该项目？历史仍可查看，所有窗口将停止接受新任务。";
                if (MessageBox.Show(Window, project + "\n\n" + message, "NexCode", MessageBoxButton.OKCancel,
                    MessageBoxImage.Question, MessageBoxResult.Cancel) == MessageBoxResult.OK) {
                    Error(null);
                    Write(new { action, expectedPolicyVersion = version, requestId = Guid.NewGuid().ToString() });
                }
            };
            Button("ToggleNav").Click += delegate {
                if (!(expert && drawer == "cluster") && drawer != "" && Active != null && Active.tasks != null && Window.ActualWidth < 1120) {
                    hideNav = false;
                    Toggle("");
                    return;
                } else hideNav = !hideNav;
                Layout();
            };
            Button("NewChat").Click += delegate { Navigate("new"); };
            Button("NewRun").Click += delegate { Navigate("plan"); };
            Button("ProjectFolder").Click += delegate { folderClosed = !folderClosed; History(); };
            Button("BackToWorkspace").Click += delegate { SelectConversation(null); };
            Button("Intervene").Click += delegate {
                if (Worker == null || !Button("Intervene").IsEnabled) return;
                intervening = !intervening;
                UpdateSend();
                if (intervening) input.Focus();
            };
            Button("Cluster").Click += delegate { Toggle("cluster"); };
            Button("Tasks").Click += delegate { Toggle("tasks"); };
            Button("ClosePanel").Click += delegate { Toggle(""); };
            Button("Send").Click += delegate { Submit(); };
            var filter = Find<TextBox>("Filter");
            Action search = delegate {
                filter.Visibility = Show(filter.Visibility != Visibility.Visible);
                if (filter.Visibility == Visibility.Visible) filter.Focus();
                else filter.Clear();
            };
            Button("Search").Click += delegate { search(); };
            filter.TextChanged += delegate { folderClosed = false; History(); };
            input.TextChanged += delegate { UpdateSend(); };
            input.PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Key != Key.Return || Keyboard.Modifiers != ModifierKeys.None) return;
                e.Handled = true;
                Submit();
            };
            Window.PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (AccountsOpen) {
                    if (e.Key == Key.Escape) { ShowAccounts(false); e.Handled = true; }
                    return;
                }
                if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.K) {
                    hideNav = false;
                    if (Window.ActualWidth < 1120 && !(expert && drawer == "cluster")) Toggle("");
                    Layout();
                    if (filter.Visibility != Visibility.Visible) search();
                    else { filter.Focus(); filter.SelectAll(); }
                    e.Handled = true;
                } else if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.N && Button("NewChat").IsEnabled) {
                    Navigate("new");
                    e.Handled = true;
                } else if (e.Key == Key.Escape) {
                    if (filter.IsKeyboardFocusWithin) { search(); input.Focus(); }
                    else if (intervening) { intervening = false; UpdateSend(); }
                    else if (review.IsEnabled) StopReview();
                    else Toggle("");
                }
            };
            Window.SizeChanged += delegate { Layout(); };
            Window.Closed += delegate { review.Stop(); runtime.Dispose(); };
            Layout();
            UpdateSend();
            runtime = new Runtime(home, project, live, plan, Window.Dispatcher, Receive, testHome);
        }

        void Open(bool useLive, bool choose, bool manage = false, string selectedPlan = null)
        {
            string dir = project;
            if (choose) {
                using (var dialog = new System.Windows.Forms.FolderBrowserDialog()) {
                    dialog.Description = "选择受信任的项目目录。将在新窗口中打开，原会话继续保留。";
                    dialog.SelectedPath = project;
                    dialog.ShowNewFolderButton = false;
                    if (dialog.ShowDialog() != System.Windows.Forms.DialogResult.OK) return;
                    dir = dialog.SelectedPath;
                }
            }
            string args = useLive ? "--live" : "";
            if (manage) args += " --accounts";
            if (selectedPlan != null) args += " --review-plan";
            if (selectedPlan != null || plan != null) args += " --plan \"" + Path.GetFullPath(selectedPlan ?? plan) + "\"";
            try {
                Process.Start(new ProcessStartInfo(Path.Combine(home, "NexCode.exe"), args) {
                    WorkingDirectory = dir, UseShellExecute = false
                });
            } catch (Exception ex) { Error(ex.Message); }
        }

        void Error(string text)
        {
            Label("Error").Text = text;
            Label("Error").Visibility = Show(!String.IsNullOrEmpty(text));
        }

        void Write(object message)
        {
            try { runtime.Send(message); }
            catch (IOException ex) { Receive(new Reply { fatal = ex.Message }); }
        }

        void Save()
        {
            if (route == "" || EmptyExpert) return;
            drafts[ViewKey] = input.Text;
            if (!expert) offsets[ViewKey] = scroll.VerticalOffset;
        }

        void SelectConversation(Work task)
        {
            if (state == null || disconnected || pending || moving) return;
            Save();
            FocusConversation(task);
        }

        void FocusConversation(Work task)
        {
            Error(null);
            workerId = task == null ? null : task.id;
            workerDispatch = task == null ? null : task.dispatchId;
            intervening = workspaceClosed = false;
            if (expert && !paneIds.Contains(workerId)) paneIds.Add(workerId);
            if (expert && task == null) selections[route] = Active.cluster.roles.Single(r => r.kind == "coordinator").roleId;
            if (task != null) {
                selections[route] = Active.cluster.roles.Single(r => r.taskId == task.id).roleId;
                if (!expert && Window.ActualWidth < 1120) drawer = "";
            }
            Render(true);
        }

        void Navigate(string target)
        {
            if (state == null || disconnected || pending || moving) return;
            if (target == route && Active != null) { SelectConversation(null); return; }
            Save();
            Error(null);
            if (target == "plan" || target == "new") {
                ResetExpert();
                workerId = workerDispatch = null;
                intervening = false;
                route = target;
                Render(true);
                input.Focus();
            } else {
                moving = true;
                UpdateSend();
                Write(new { action = "select", id = target });
            }
        }

        void Receive(Reply reply)
        {
            if (disconnected) return;
            if (reply.waitingForHost != null) {
                Label("Heading").Text = "正在等待旧版主机退出";
                Label("Service").Text = "●   等待自动重连";
                thread.Children.Clear();
                thread.Children.Add(Text(reply.waitingForHost, 16, Ink, true));
                thread.Children.Add(Text("旧版主机空闲约一分钟后会自行退出。本窗口会自动重连，正在运行的任务不会被中断。", 14, Muted));
                Find<Grid>("InputArea").Visibility = Visibility.Collapsed;
                return;
            }
            if (reply.accountResult != null) {
                accountOperation = null;
                if (!reply.accountFailed) Find<TextBox>("Alias").Clear();
                AccountNotice(reply.accountResult, reply.accountFailed);
                DrawAccounts();
                if (!AccountsOpen && reply.accountFailed) Error(reply.accountResult);
                return;
            }
            StopReview(false);
            if (reply.invalidated || (reply.state != null && state != null && reply.state.projectId != state.projectId)) {
                workerId = workerDispatch = null;
                intervening = false;
                ResetExpert();
                RenderPanes(false);
                drafts.Clear();
                offsets.Clear();
                selections.Clear();
                rows.Clear();
                reviewCaption = null;
                reviewButton = null;
                state = null;
                input.Clear();
                thread.Children.Clear();
                panel.Children.Clear();
                Find<StackPanel>("History").Children.Clear();
                Label("Heading").Text = Label("Target").Text = Label("Project").Text = "";
                Label("Heading").ToolTip = null;
                accounts.ItemsSource = null;
                Button("ArchiveProject").IsEnabled = false;
                reply.fatal = "项目绑定已变化，请重新打开项目。";
            }
            if (reply.fatal != null || reply.error != null) {
                disconnected = reply.fatal != null;
                if (AccountsOpen) {
                    AccountNotice(reply.fatal ?? reply.error, true);
                    if (disconnected) ShowAccounts(false);
                }
                moving = pending = false;
                if (disconnected) {
                    Label("Service").Text = "●   Runtime 已断开";
                    Label("Service").Foreground = Color("#AE3830");
                }
                DrawPanel();
                Error(reply.fatal ?? reply.error);
                UpdateSend();
                return;
            }
            if (reply.accepted != null) {
                if (route == "plan") {
                    budgets.Clear();
                    allowHandoff=false;
                    handoffPool=null;
                    development=false;
                    writeFiles=null;
                }
                drafts[ViewKey] = "";
                input.Clear();
                return;
            }
            bool enter = state == null || moving || pending;
            bool sent = pending;
            string steeringKey = Worker!=null && (Worker.messages??new Message[0]).Any(m=>m.delivery=="steering")
                ? ViewKey : null;
            var previousAccount = Available(accounts.SelectedItem as string);
            state = reply.state;
            if (previousAccount != null) {
                var now = Available(previousAccount.account);
                if (now == null || previousAccount.accountId != now.accountId || previousAccount.bindingVersion != now.bindingVersion)
                    accounts.SelectedItem = null;
            }
            if (enter && !(sent && workerId != null && state.session != null && state.session.id == route)) {
                string next = state.session == null ? "new" : state.session.id;
                if (route != next) { ResetExpert(); drawer = "cluster"; }
                route = next;
                workerId = workerDispatch = null;
                intervening = workspaceClosed = folderClosed = false;
            } else if (workerId != null && workerDispatch == null && Active != null && Active.tasks.Any(t => t.id == workerId)) {
                // A planned task has no writable input. Follow its first dispatch only.
                workerDispatch = Active.tasks.First(t => t.id == workerId).dispatchId;
            } else if (workerId != null && Worker == null) {
                Save();
                var replacement = Active == null ? null : Active.tasks.FirstOrDefault(t=>t.id==workerId && t.handoff!=null);
                if (replacement!=null) workerDispatch=replacement.dispatchId;
                else workerId = workerDispatch = null;
                intervening = false;
                enter = true;
                Error(replacement!=null ? "执行者已变化。旧派发草稿已保留，确认新目标后再介入。" : "Worker 派发已变化，请重新选择子会话。");
            }
            if (expert) {
                paneIds.RemoveAll(id => id != null && !Active.tasks.Any(t => t.id == id && !t.coordinator));
                if (enter && !paneIds.Contains(workerId)) paneIds.Add(workerId);
            }
            if (state.archived || (Worker != null && !Worker.canSteer)) intervening = false;
            moving = pending = false;
            Render(enter);
            if (showAccountsOnStart) { showAccountsOnStart = false; ShowAccounts(true); }
            if (showPlanOnStart) { showPlanOnStart = false; Navigate("plan"); }
            // A steering receipt and its final acknowledgement can redraw two different
            // ScrollViewers before WPF applies the first scroll request.
            if (!EmptyExpert && (sent || (steeringKey==ViewKey && Worker!=null))) {
                var destination = expert ? paneBodies[ViewKey] : scroll;
                destination.UpdateLayout();
                destination.ScrollToEnd();
            }
        }

        void UpdateSend()
        {
            Button("Expert").IsEnabled = state != null && !pending && !moving && !disconnected;
            bool locked = EmptyExpert || disconnected || moving || pending || state == null || state.archived;
            var worker = Worker;
            var intervene = Button("Intervene");
            intervene.Visibility = Button("BackToWorkspace").Visibility = Show(worker != null);
            Label("TargetIcon").Visibility = Show(worker == null);
            intervene.IsEnabled = worker != null && worker.canSteer && !locked;
            if (worker != null) {
                bool writable = intervening && intervene.IsEnabled;
                string target = WorkerName(worker);
                intervene.Content = intervening ? "退出介入" : "人工介入";
                intervene.Foreground = Color(intervening ? "White" : Accent);
                intervene.Background = Color(intervening ? Accent : Tint);
                intervene.ToolTip = "只向当前 " + target + " 插入消息，Esc 退出介入";
                Label("Target").Text = (intervening ? "你 → " : "总 Agent ↔ ") + target;
                Label("Hint").Text = state.archived ? "项目已归档，仅可查看。" :
                    worker.canSteer ? (intervening ? "补充给 " + target + " 的要求…" : "点击「人工介入」向当前 Worker 插话") :
                    worker.status == "running" ? "等待当前执行轮次可接收消息…" : "仅在 Worker 执行期间可介入";
                input.IsReadOnly = !writable;
                Button("Send").IsEnabled = writable && !String.IsNullOrWhiteSpace(input.Text);
                Label("Hint").Visibility = Show(input.Text.Length == 0);
                return;
            }
            bool ready = state != null && (route == "new" || route == "plan" || state.busy == null);
            bool usable = route == "new" || route == "plan" || (state != null && state.session != null && state.session.account != null);
            if (live && state != null && route == "new") usable = Available(accounts.SelectedItem as string) != null;
            if (live && state != null && route == "plan") usable = PlanTasks.All(t => assignments.ContainsKey(t.id) && assignments[t.id] != null);
            input.IsReadOnly = locked || (!usable && ready);
            Button("Send").IsEnabled = !locked && usable && ready && !String.IsNullOrWhiteSpace(input.Text);
            Label("Hint").Visibility = Show(input.Text.Length == 0);
        }

        void Submit()
        {
            if (!Button("Send").IsEnabled) return;
            Error(null);
            bool fresh = route == "new" || route == "plan";
            var worker = Worker;
            if (workerId != null && (worker == null || !intervening || !worker.canSteer)) return;
            pending = true;
            UpdateSend();
            if (worker != null) {
                Write(new {
                    action = "submit", kind = "steer", id = route, taskId = worker.id,
                    dispatchId = workerDispatch, sessionId = worker.sessionId, text = input.Text.Trim(),
                    generation = worker.context == null ? 1 : worker.context.generation,
                    requestId = Guid.NewGuid().ToString(), instance = state.instance, policyVersion = state.policyVersion
                });
                return;
            }
            var bindings = new List<object>();
            if (live && fresh) {
                if (route == "plan") {
                    foreach (var task in PlanTasks) {
                        var a = assignments[task.id];
                        Dictionary<string,int> budget;
                        if (!ReadBudget(task.id,out budget)) {
                            pending = false;
                            Error(Name(task) + " 的窗口上界应为 1–100 的整数百分点，含余量不能超过 100。");
                            UpdateSend();
                            return;
                        }
                        if (a.account == AutoAccount)
                            bindings.Add(new { taskId=task.id, automatic=true, poolVersion=a.accountId, budget });
                        else bindings.Add(new { taskId = task.id, a.account, a.accountId, a.bindingVersion, budget });
                    }
                } else {
                    var a = Available(accounts.SelectedItem as string);
                    bindings.Add(new { a.account, a.accountId, a.bindingVersion });
                }
            }
            Write(new {
                action = "submit", kind = route == "plan" ? "run" : "chat",
                dynamic = route == "plan" && autonomous,
                review = route == "plan" && autonomous && confirmAdditions,
                development = route=="plan" && autonomous && development ? writeFiles : null,
                handoff = route=="plan" && autonomous && allowHandoff && (live || !development) ? new {poolVersion=handoffPool} : null,
                bindings = live && fresh ? bindings : null,
                id = fresh ? null : route, text = input.Text.Trim(),
                account = fresh ? (string)accounts.SelectedItem : state.session.account,
                requestId = Guid.NewGuid().ToString(), instance = state.instance, revision = state.revision,
                policyVersion = state.policyVersion, eventSequence = fresh ? 0 : state.session.eventSequence
            });
        }

        Session Active { get { return route == "new" || route == "plan" || state == null ? null : state.session; } }

        void Layout()
        {
            bool hasTasks = Active != null && Active.tasks != null;
            bool top = expert && drawer == "cluster";
            bool compact = expert && Window.ActualHeight < 720;
            bool right = hasTasks && drawer != "" && !top;
            var frame = Find<Border>("PanelFrame");
            frame.Visibility = Show(hasTasks && drawer != "");
            Grid.SetColumn(frame, top ? 1 : 2);
            Grid.SetRow(frame, top ? 1 : 0);
            Grid.SetRowSpan(frame, top ? 1 : 4);
            frame.Background = drawer == "cluster" ? (Brush)Window.Resources["ClusterPaper"] : Color("#F7FAF9");
            frame.Margin = top ? new Thickness(18, compact ? 4 : 10, 18, compact ? 4 : 10) : new Thickness(0, 16, 16, 16);
            frame.MaxHeight = top ? 290 : Double.PositiveInfinity;
            var panelScroll = Find<ScrollViewer>("PanelScroll");
            panelScroll.VerticalAlignment = drawer == "cluster" ? VerticalAlignment.Center : VerticalAlignment.Stretch;
            panelScroll.Margin = new Thickness(0, top && Active.tasks.Count(t => !t.coordinator) <= 3 ? -36 : 0, 0, 0);
            Button("Expert").Visibility = Button("Motion").Visibility = Show(drawer == "cluster");
            Button("Expert").Background = Color(expert ? Accent : Tint);
            Button("Expert").Foreground = Color(expert ? "White" : Accent);
            Button("Expert").Content = expert ? "退出专家模式" : "专家模式";
            Button("Expert").ToolTip = expert ? "返回单会话" : "将集群移至顶部，并排查看会话";
            Find<Border>("WorkspaceHeader").Padding = new Thickness(16, compact ? 4 : 14, 16, compact ? 4 : 14);
            Find<Border>("InputFrame").Padding = compact ? new Thickness(12, 5, 12, 5) : new Thickness(15, 12, 15, 12);
            Find<StackPanel>("Composer").MaxWidth = expert ? Double.PositiveInfinity : 760;
            Find<StackPanel>("Composer").Margin = expert ? new Thickness(18, 6, 18, 8) : new Thickness(34, 10, 34, 16);
            input.MinHeight = compact ? 28 : expert ? 36 : 55;
            input.MaxHeight = compact ? 48 : expert ? 80 : 152;
            double width = Window.ActualWidth > 0 ? Window.ActualWidth : Window.Width;
            Find<ColumnDefinition>("PanelWidth").Width = new GridLength(right ? (width < 1200 ? 364 : 396) : 0);
            Find<ColumnDefinition>("NavWidth").Width = new GridLength(hideNav || (right && width < 1120) ? 0 : width < 1280 ? 222 : 248);
            Button("Cluster").Visibility = Button("Tasks").Visibility = Show(hasTasks);
            Button("Cluster").Background = Color(drawer == "cluster" ? Tint : "Transparent");
            Button("Tasks").Background = Color(drawer == "tasks" ? Tint : "Transparent");
            Button("Cluster").Foreground = Color(drawer == "cluster" ? Accent : Muted);
            Button("Tasks").Foreground = Color(drawer == "tasks" ? Accent : Muted);
        }

        void Toggle(string next)
        {
            StopReview(false);
            drawer = drawer == next ? "" : next;
            Layout();
            DrawPanel();
            Reveal(panel);
        }

        static DockPanel CommandLabel(string glyph, string title, string shortcut = null)
        {
            var row = new DockPanel { VerticalAlignment = VerticalAlignment.Center };
            row.Children.Add(new TextBlock { FontFamily = new FontFamily("Segoe MDL2 Assets"), Text = glyph,
                FontSize = 15, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 9, 0) });
            if (shortcut != null) {
                var hint = new TextBlock { Text = shortcut, FontSize = 12, Opacity = .8, VerticalAlignment = VerticalAlignment.Center };
                DockPanel.SetDock(hint, Dock.Right);
                row.Children.Add(hint);
            }
            row.Children.Add(new TextBlock { Text = title, VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis });
            return row;
        }

        static void Reveal(UIElement item)
        {
            if (!SystemParameters.ClientAreaAnimation) return;
            var move = new TranslateTransform();
            item.RenderTransform = move;
            var duration = TimeSpan.FromMilliseconds(190);
            move.BeginAnimation(TranslateTransform.YProperty, new DoubleAnimation(7, 0, duration) {
                EasingFunction = new QuadraticEase { EasingMode = EasingMode.EaseOut }, FillBehavior = FillBehavior.Stop });
            item.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(.55, 1, duration) { FillBehavior = FillBehavior.Stop });
        }

        static Border Activity()
        {
            var dot = new Border { Width = 8, Height = 8, CornerRadius = new CornerRadius(4), Background = Color(Accent),
                VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(4, 0, 10, 0) };
            if (SystemParameters.ClientAreaAnimation)
                dot.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(.3, 1, TimeSpan.FromMilliseconds(650)) {
                    AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever });
            return dot;
        }

        static TextBlock Text(string value, double size = 14, string color = Ink, bool strong = false)
        {
            return new TextBlock { Text = value, FontSize = size, Foreground = Color(color),
                TextWrapping = TextWrapping.Wrap, FontWeight = strong ? FontWeights.SemiBold : FontWeights.Normal,
                VerticalAlignment = VerticalAlignment.Center, LineHeight = Math.Ceiling(size * 1.6) };
        }

        static Button ActionButton(object content, Action click, string bg = "#00FFFFFF", string border = "#00FFFFFF")
        {
            var b = new Button { Content = content, Background = Color(bg), BorderBrush = Color(border) };
            b.Click += delegate { click(); };
            return b;
        }

        static Border Card(UIElement content, string fill, string stroke, int padding, int radius)
        {
            return new Border { Child = content, Background = Color(fill), BorderBrush = Color(stroke),
                BorderThickness = new Thickness(1), Padding = new Thickness(padding), CornerRadius = new CornerRadius(radius) };
        }

        static TextBlock Center(string value, int size = 13, string color = Ink, bool strong = false)
        {
            var t = Text(value, size, color, strong);
            t.TextAlignment = TextAlignment.Center;
            t.TextWrapping = TextWrapping.NoWrap;
            t.TextTrimming = TextTrimming.CharacterEllipsis;
            return t;
        }

        bool autonomous, confirmAdditions;
        bool allowHandoff;
        string handoffPool;
        Work[] PlanTasks {
            get {
                if (!autonomous) return state.plan;
                return new [] {
                    new Work { id="coord-0", agent="codex", coordinator=true, account=live ? null : "alpha",
                        title="总 Agent", prompt="拆解目标，读取每批报告，决定追加核查或交付。每轮使用同一账号。" },
                    new Work { id="worker-template", agent="codex", account=live ? null : "beta",
                        title="Worker", prompt="执行各自的授权任务。固定账号依次执行，也可使用项目账号池并行分配。" }
                };
            }
        }

        string WorkerName(Work task)
        {
            return "Worker " + (Active.tasks.TakeWhile(t => t != task).Count(t => !t.coordinator) + 1);
        }

        static string Name(Work t)
        {
            if (!String.IsNullOrEmpty(t.title)) return t.title;
            if (t.coordinator) return t.round == 0 ? "总 Agent · 规划" :
                t.evidence != null ? "总 Agent · 最终交付" : "总 Agent · 第 " + t.round + " 批验收";
            switch (t.id) {
                case "architecture": return "架构审查";
                case "testing": return "测试审查";
                case "lead": return "结果汇总";
                default: return t.id;
            }
        }

        static string HandoffLabel(Work task)
        {
            var move=task.handoff;
            string state=move.state=="confirmed" ? "已接替" : move.state=="restoring" ? "等待认领确认" :
                move.state=="waiting" ? "等待可用替补" : move.state=="draining" ? "正在停止原执行" :
                move.state=="cancelled" ? "已取消" : move.state=="uncertain" ? "退出待核对" : "接替未完成";
            return (move.cause=="proactive" ? "主动交接" : "额度耗尽") + "  ·  " + move.original +
                (move.successor==null ? "" : " → "+move.successor) + "  ·  " + state;
        }

        static string Status(Work t)
        {
            if (t.handoff!=null && t.handoff.state=="waiting") return "等待替补";
            if (t.handoff!=null && t.handoff.state=="restoring") return "认领中";
            if (t.handoff!=null && t.handoff.state=="draining") return "交接中";
            switch (t.status) {
                case "pending": return "待派发";
                case "waiting": return "等待答复";
                case "approval": return "等待审批";
                case "running": return "执行中";
                case "completed": return "已交付";
                case "failed": return "失败";
                case "blocked": return "已阻断";
                case "ready": return "待领取";
                case "uncertain": return "待核对";
                case "cancelled": return "已取消";
                case "skipped": return "未启动";
                default: return "状态未知";
            }
        }

        void History()
        {
            if (state == null) return;
            var list = Find<StackPanel>("History");
            list.Children.Clear();
            Label("FolderArrow").Text = folderClosed ? "\uE76C" : "\uE70D";
            if (folderClosed) return;
            string filter = Find<TextBox>("Filter").Text.Trim();
            foreach (var session in state.sessions) {
                bool run = session.kind == "run";
                bool current = session.id == route;
                bool match = session.title.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0;
                var children = current && run ? Active.tasks.Where(t=>!t.coordinator).ToArray() : null;
                if (!match && (children == null || !children.Any(t => Name(t).IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0))) continue;
                var line = new DockPanel { Margin = new Thickness(0, 1, 0, 1) };
                bool expanded = children != null && !workspaceClosed;
                if (run) {
                    var arrow = ActionButton(expanded ? "\uE70D" : "\uE76C", () => {
                        if (!current) { Navigate(session.id); return; }
                        workspaceClosed = !workspaceClosed;
                        History();
                    });
                    arrow.FontFamily = new FontFamily("Segoe MDL2 Assets");
                    arrow.FontSize = 11;
                    arrow.Padding = new Thickness(0);
                    arrow.Width = 24;
                    arrow.Tag = "expand-" + session.id;
                    arrow.ToolTip = expanded ? "收起子会话" : "展开子会话";
                    line.Children.Add(arrow);
                }
                var txt = CommandLabel(run ? "\uE716" : "\uE8BD", session.title);
                bool chosen = current && workerId == null && !EmptyExpert;
                var item = ActionButton(txt, () => Navigate(session.id), chosen ? "#E6F5EF" : "Transparent");
                item.Foreground = Color(current ? Accent : Ink);
                item.FontSize = 13;
                item.Height = 38;
                item.Tag = "session-" + session.id;
                item.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                item.ToolTip = session.title;
                line.Children.Add(item);
                list.Children.Add(line);
                if (!expanded) continue;
                var tree = new StackPanel();
                for (int i = 0; i < children.Length; i++) {
                    var task = children[i];
                    if (!match && Name(task).IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                    bool selected = workerId == task.id;
                    var label = new DockPanel();
                    if (task.status == "running") {
                        var dot = Activity();
                        DockPanel.SetDock(dot, Dock.Right);
                        label.Children.Add(dot);
                    }
                    var number = Card(Center("W" + (i + 1), 12, selected ? Accent : Muted, true),
                        selected ? "White" : Tint, "Transparent", 0, 11);
                    number.Width = 29;
                    number.Margin = new Thickness(0, 0, 8, 0);
                    label.Children.Add(number);
                    var name = Text(Name(task), 13, selected ? Accent : Ink, selected);
                    name.TextWrapping = TextWrapping.NoWrap;
                    name.TextTrimming = TextTrimming.CharacterEllipsis;
                    label.Children.Add(name);
                    var child = ActionButton(label, () => SelectConversation(task), selected ? "#E6F5EF" : "Transparent");
                    child.Tag = "worker-" + task.id;
                    child.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                    child.ToolTip = "Worker " + (i + 1) + "  ·  " + Name(task) + "  ·  " + task.account;
                    child.Margin = new Thickness(7, 1, 0, 1);
                    child.Padding = new Thickness(10, 5, 4, 5);
                    tree.Children.Add(child);
                }
                list.Children.Add(new Border { Child = tree, BorderBrush = Color("#DFEBE8"),
                    BorderThickness = new Thickness(1, 0, 0, 0), Margin = new Thickness(36, 1, 0, 6) });
            }
            if (list.Children.Count == 0) list.Children.Add(Center(filter.Length > 0 ? "没有匹配的对话" : "暂无对话", 13, Muted));
        }

        void Paragraph(string message, bool user = false, bool error = false, StackPanel destination = null)
        {
            var body = destination ?? thread;
            if (user) {
                var bubble = Card(Text(message, 15), "#E6F5EF", "#E6F5EF", 13, 16);
                bubble.Padding = new Thickness(17, 11, 17, 11);
                bubble.HorizontalAlignment = HorizontalAlignment.Right;
                bubble.Margin = new Thickness(35, 0, 0, 20);
                body.Children.Add(bubble);
            } else {
                body.Children.Add(new TextBox {
                    Text = message, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, FontSize = 15,
                    BorderThickness = new Thickness(0), Background = Brushes.Transparent, IsReadOnlyCaretVisible = false,
                    Foreground = Color(error ? "#AC3424" : Ink), Margin = new Thickness(0, 8, 0, 16)
                });
            }
        }

        void ShowProjectMemory(ProjectRule candidate = null)
        {
            if (state==null || disconnected || state.archived) return;
            var prior = state;
            var rules = prior.projectRules ?? new ProjectRule[0];
            var dialog = new Window { Owner=Window, Title="项目记忆 · "+prior.project, Width=560,
                SizeToContent=SizeToContent.Height, WindowStartupLocation=WindowStartupLocation.CenterOwner,
                ResizeMode=ResizeMode.NoResize, ShowInTaskbar=false, Background=Brushes.White };
            var form = new StackPanel { Margin=new Thickness(24) };
            dialog.Content=form;
            form.Children.Add(Text("项目记忆",21,Ink,true));
            form.Children.Add(Text("确认后，本项目后续对话和任务会把规则发送给执行账号。请勿填写密钥或私人信息。撤销无法收回已经发送的内容。",13,Muted));
            var list=new ComboBox { Margin=new Thickness(0,16,0,12), Padding=new Thickness(7) };
            list.Items.Add("＋ 新建项目规则");
            foreach (var rule in rules) list.Items.Add(rule.topic+"  ·  v"+rule.version+
                (rule.body==null ? "  已撤销" : rule.policyVersion!=prior.policyVersion ? "  待重新确认" : "  已生效"));
            form.Children.Add(list);
            form.Children.Add(Text("主题",13,Ink,true));
            var topic=new TextBox {MaxLength=60,Padding=new Thickness(7),Margin=new Thickness(0,6,0,12)};
            form.Children.Add(topic);
            form.Children.Add(Text("共享规则",13,Ink,true));
            var body=new TextBox {MaxLength=1600,Height=145,AcceptsReturn=true,TextWrapping=TextWrapping.Wrap,
                VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Padding=new Thickness(7),Margin=new Thickness(0,6,0,12)};
            form.Children.Add(body);
            var bar=new WrapPanel {HorizontalAlignment=HorizontalAlignment.Right};
            ProjectRule selected=null;
            Action<bool> apply = revoke=>{
                var key=topic.Text.Trim();
                var value=revoke ? null : body.Text.Trim();
                if (key.Length==0 || (!revoke && value.Length==0) || (selected==null && rules.Any(r=>r.topic==key))) {
                    MessageBox.Show(dialog,"请填写主题和规则，修改已有主题时请从上方列表选择。"); return;
                }
                var question=(revoke ? "撤销此规则" : "向本项目的执行账号共享此规则")+"？\n\n"+prior.project+"  /  "+key+
                    "  ·  v"+((selected==null ? 0 : selected.version)+1)+"\n"+(revoke ? selected.body : value);
                if (MessageBox.Show(dialog,question,"确认项目记忆",MessageBoxButton.OKCancel,MessageBoxImage.Question,MessageBoxResult.Cancel)!=MessageBoxResult.OK) return;
                Write(new {action="memory.set",topic=key,body=value,confirmed=true,prior.instance,prior.projectId,
                    expectedVersion=selected==null ? 0 : selected.version,expectedPolicyVersion=prior.policyVersion,
                    requestId=Guid.NewGuid().ToString()});
                dialog.Close();
            };
            var remove=ActionButton("撤销规则",()=>apply(true));
            bar.Children.Add(remove);
            bar.Children.Add(ActionButton("取消",()=>dialog.Close()));
            bar.Children.Add(ActionButton("确认并共享",()=>apply(false),Tint));
            form.Children.Add(bar);
            list.SelectionChanged+=delegate {
                selected=list.SelectedIndex>0 ? rules[list.SelectedIndex-1] : null;
                topic.IsReadOnly=selected!=null;
                topic.Text=selected==null ? "" : selected.topic;
                body.Text=selected==null ? "" : selected.body ?? "";
                remove.IsEnabled=selected!=null && selected.body!=null;
            };
            list.SelectedIndex=0;
            if (candidate!=null) {
                list.SelectedIndex=Array.FindIndex(rules,r=>r.topic==candidate.topic)+1;
                topic.Text=candidate.topic;
                body.Text=candidate.body;
            }
            dialog.ShowDialog();
        }

        static string ContextSummary(ContextUsage usage)
        {
            if (usage == null) return "尚无用量数据";
            string meter = usage.used.HasValue && usage.capacity.HasValue ?
                String.Format("估计 {0:N0} / {1:N0} tokens  ·  {2:P0}",usage.used,usage.capacity,(double)usage.used.Value / usage.capacity.Value) :
                "用量或窗口未知";
            string status = usage.state=="saved" ? "快照 v" + usage.version + " 已校验" :
                usage.state=="requested" ? "已请求重写" : usage.state=="missed" ? "本轮未收到有效快照" :
                usage.state=="insufficient" ? "重写余量不足" : usage.threshold.HasValue ?
                String.Format("重写阈值 {0:N0}",usage.threshold) : "暂无法判断阈值";
            string restored = usage.recovery=="confirmed" ? "  ·  已从快照 v"+usage.restoredVersion+" 恢复" :
                usage.recovery=="unconfirmed" ? "  ·  恢复未确认" : usage.recovery!=null ? "  ·  等待恢复确认" : "";
            return meter + "  ·  " + status + restored + (usage.compacted ? "  ·  已检测到底层压缩" : "");
        }

        void WorkerConversation(Work task, StackPanel body)
        {
            string name = WorkerName(task);
            if (!expert) body.Children.Add(Identity(task));
            if (task.context!=null) body.Children.Add(Text(ContextSummary(task.context),13,Muted));
            if (task.handoff!=null) body.Children.Add(Text(HandoffLabel(task),13,Accent,true));
            if (!expert || task.context != null) body.Children.Add(new Border { Background = Color(Line), Height = 1, Margin = new Thickness(0, 16, 0, 22) });
            bool dispatched = task.dispatchId != null;
            body.Children.Add(Text(dispatched ? "总 Agent   ·   任务派发" : "总 Agent   ·   计划任务", 14, Accent, true));
            Paragraph(task.acceptance == null ? task.prompt : task.title + "\n验收标准  " + task.acceptance + "\n交付物  " + task.deliverable, destination: body);
            DrawInbox(Active,body,task.id);
            if (task.inputs != null && task.inputs.Length > 0) {
                var sources = task.inputs.Select(i => Active.tasks.Single(t => t.id == i.id)).Select(Name);
                var inputs = Text("上游输入    " + String.Join("、", sources), 13, Muted);
                inputs.Margin = new Thickness(0, 0, 0, 18);
                body.Children.Add(inputs);
            }
            foreach (var message in task.messages ?? new Message[0]) {
                bool user = message.role == "user";
                if (user) {
                    string delivery = message.delivery == "steered" ? "已接收" :
                        message.delivery == "steering" ? "发送中" :
                        message.delivery == "steer_rejected" ? "未接收" : "投递未确认，请勿重复发送";
                    var label = Text("我   ·   人工介入   ·   " + delivery, 13,
                        message.delivery == "steered" ? Green : Muted);
                    label.HorizontalAlignment = HorizontalAlignment.Right;
                    label.Margin = new Thickness(0, 0, 2, 5);
                    body.Children.Add(label);
                } else body.Children.Add(Text(name, 14, Accent, true));
                Paragraph(message.text, user, destination: body);
            }
            if (!String.IsNullOrEmpty(task.output)) {
                body.Children.Add(Text(name + "   →   总 Agent", 14, Accent, true));
                Paragraph(task.output, destination: body);
            } else if (task.error != null) Paragraph(task.error, false, true, body);
            else {
                var status = new DockPanel();
                if (task.status == "running") status.Children.Add(Activity());
                status.Children.Add(Text(name + "   ·   " + Status(task), 14, Muted));
                body.Children.Add(status);
            }
        }

        void Render(bool enter)
        {
            StopReview(false);
            rows.Clear();
            reviewButton = null;
            reviewCaption = null;
            if (enter) collapsed = false;
            Session active = Active;
            double before = scroll.VerticalOffset;
            bool bottom = scroll.ScrollableHeight - before < 8;
            if (enter) {
                input.Text = drafts.ContainsKey(ViewKey) ? drafts[ViewKey] : "";
                input.CaretIndex = input.Text.Length;
            }
            Label("Project").Text = state.project;
            Label("Project").ToolTip = project;
            Label("Heading").Text = Worker != null ? active.title :
                active != null ? active.title : (route == "new" ? "新对话" : "新建协作");
            Label("Heading").ToolTip = Label("Heading").Text;
            Label("Service").Text = state.busy != null ? "●   Runtime 执行中" : "●   本地 Runtime 已连接";
            Label("Service").Foreground = Color("#197051");
            Button("NewChat").IsEnabled = Button("NewRun").IsEnabled = !state.archived;
            Button("ArchiveProject").IsEnabled = true;
            Button("ProjectMemory").IsEnabled = !disconnected && !state.archived && !pending && !moving;
            Button("ArchiveProject").Content = CommandLabel("\uE7B8", state.archived ? "恢复当前项目" : "归档当前项目");
            Label("ModeTag").Text = state.archived ? "已归档 · 只读" : live ? "将消耗额度" : "离线演示";
            Label("ModeTag").Foreground = Color(live ? "#A75811" : Muted);
            Label("Footer").Text = (state.archived ? "已归档   ·   仅可查看历史     " : "本机保存   ·   关闭窗口后任务继续运行     ") + project;
            Label("Footer").ToolTip = project;
            if (!state.workerInput) Label("Footer").Text = "旧版主机不支持人工介入。请关闭所有客户端，待主机空闲退出后重开新版。";
            else if (Worker != null) Label("Footer").Text = "只向当前 Worker 插话   ·   最终报告可能交给下游账号   ·   Esc 退出介入";
            UpdateAccounts();
            accounts.Visibility = Show(route == "new");
            Label("Target").Text = route == "plan" ? "多 Agent 协作" : route == "new" ? "Codex" :
                active.tasks == null ? "Codex  ·  " + active.account :
                active.account != null ? "总 Agent  ·  " + active.account : "总 Agent  ·  协作记录";
            Label("Hint").Text = route == "plan" ? (autonomous ? "描述目标、范围和验收要求…" : "输入本次协作目标…") : route == "new" || active.tasks == null ?
                "向 Codex 发送消息…" : active.account != null ? "针对最终报告追问…" :
                active.status == "running" ? "正在执行计划…" : "没有可追问的单一最终报告";
            Layout();
            UpdateSend();
            History();
            thread.Children.Clear();
            if (live && (route == "new" || route == "plan") && state.accounts.Length == 0) {
                var add = ActionButton("账号管理", () => ShowAccounts(true), Tint);
                add.HorizontalAlignment = HorizontalAlignment.Center;
                add.Margin = new Thickness(0,16,0,0);
                thread.Children.Add(add);
                Label("Hint").Text = "请先添加或启用 Codex 账号";
            }
            if (!expert && Worker != null) {
                WorkerConversation(Worker, thread);
            } else if (route == "new") {
                var mark = Robot(true, false);
                mark.Margin = new Thickness(0, 92, 0, 16);
                thread.Children.Add(mark);
                var title = Center("今天想做什么？", 26, Ink, true);
                title.Margin = new Thickness(0, 0, 0, 8);
                thread.Children.Add(title);
                thread.Children.Add(Center(live && state.accounts.Length == 0 ? "登录 Codex 后，即可开始对话或协作。" :
                    "选择一个账号开始只读对话，或新建多 Agent 协作。", 14, Muted));
                if (!live || state.accounts.Length > 0) Suggestions("梳理项目结构", "解释核心流程", "查找测试盲区");
            } else if (route == "plan") {
                var modes = new WrapPanel { Margin = new Thickness(0,0,0,18) };
                foreach (bool dynamicMode in new [] {false,true}) {
                    var mode = ActionButton(dynamicMode ? "总 Agent 自主协作" : "固定计划", () => {
                        if (autonomous == dynamicMode || pending) return;
                        autonomous = dynamicMode;
                        assignments.Clear();
                        budgets.Clear();
                        Render(false);
                    }, autonomous == dynamicMode ? Tint : "White");
                    mode.Tag = dynamicMode ? "autonomous" : "fixed-plan";
                    mode.Foreground = Color(autonomous == dynamicMode ? Accent : Muted);
                    modes.Children.Add(mode);
                }
                thread.Children.Add(modes);
                var planTitle = new DockPanel();
                var choosePlan = ActionButton("打开其他计划…", () => {
                    var picker = new Microsoft.Win32.OpenFileDialog {
                        Filter = "协作计划 (*.json)|*.json", Title = "选择受信任的协作计划，在新窗口中打开"
                    };
                    if (picker.ShowDialog(Window) == true) Open(live, false, false, picker.FileName);
                }, Tint);
                DockPanel.SetDock(choosePlan, Dock.Right);
                if (!autonomous) planTitle.Children.Add(choosePlan);
                planTitle.Children.Add(Text(autonomous ? "由总 Agent 拆解目标" : "核对协作计划", 22, Ink, true));
                thread.Children.Add(planTitle);
                Paragraph(autonomous ? "默认只读，最多 3 批、8 个核查任务、4 次规划与验收。额外最多 3 次提问，答疑、交还和继续执行分别消耗额度。问题、进度和报告可能在授权账号间共享。" +
                    (live ? "预算按每次执行单独计算。" : "离线模式使用预设的模拟任务。") :
                    "输入的目标会追加到每项任务。跨账号依赖会把报告交给下游账号。");
                if (autonomous) {
                    var approve = new CheckBox { Content="首批之后，每批追加任务先由我确认", IsChecked=confirmAdditions,
                        Foreground=Color(Ink), Margin=new Thickness(0,0,0,16), Tag="require-review" };
                    approve.Click+=delegate { confirmAdditions=approve.IsChecked==true; };
                    thread.Children.Add(approve);
                    if (live && handoffPool!=state.poolVersion) allowHandoff=false;
                    var fallback=new CheckBox { Content=live ? "允许总 Agent 和 Worker 从当前项目池自动接替" : "演示 Worker 主动交接和总 Agent 额度耗尽接替",
                        IsEnabled=!live || state.managedAccounts.Any(a=>a.poolWeight>0), IsChecked=allowHandoff,
                        Foreground=Color(Ink), Margin=new Thickness(0,0,0,6), Tag="auto-handoff" };
                    fallback.Click+=delegate {
                        allowHandoff=fallback.IsChecked==true;
                        handoffPool=allowHandoff ? state.poolVersion : null;
                    };
                    thread.Children.Add(fallback);
                    DevelopmentOptions(thread,approve,fallback);
                    var note=Text(live ? "每个角色最多接替一次。替补可读取任务、已确认的介入指令、获准报告及共享进度。请为两类角色设置窗口预算，接替会消耗额度。" :
                        "演示使用模拟账号，不访问真实项目池。",13,Muted);
                    note.Margin=new Thickness(0,0,0,14);
                    thread.Children.Add(note);
                }
                if (live) {
                    var pool = state.managedAccounts.Where(a=>a.poolWeight>0).Select(a=>a.account).ToArray();
                    var manage = ActionButton(pool.Length == 0 ? "设置项目账号池" : "项目账号池  ·  " + pool.Length + " 个账号", () => ShowAccounts(true), Tint);
                    if (pool.Length > 0) manage.ToolTip = String.Join("、",pool);
                    manage.HorizontalAlignment = HorizontalAlignment.Left;
                    thread.Children.Add(manage);
                    Paragraph("预算单位为百分点。固定账号可留空。使用自动分配时请为各窗口和最终汇总填写上界，可信样本不足的任务将等待。");
                }
                foreach (Work t in PlanTasks) {
                    var task = new StackPanel();
                    task.Children.Add(Text(Name(t) + "    ·    " + t.agent + (live ? "   执行账号" : " / " + t.account), 15, Accent, true));
                    if (live) {
                        var editor = new WrapPanel();
                        task.Children.Add(TaskAccount(t,editor));
                        task.Children.Add(editor);
                    }
                    var prompt = new TextBox { Text = t.prompt, IsReadOnly = true, BorderThickness = new Thickness(0),
                        TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 8, 0, 10), Foreground = Color(Ink) };
                    task.Children.Add(prompt);
                    if (!autonomous) task.Children.Add(Text("上游报告    " + (t.dependsOn.Length == 0 ? "无" : String.Join("、", t.dependsOn)), 13, Muted));
                    var card = Card(task, "White", Line, 16, 14);
                    card.Margin = new Thickness(0, 0, 0, 12);
                    thread.Children.Add(card);
                }
            } else {
                if (active.tasks != null) {
                    Paragraph(active.goal, true);
                    var heading = new DockPanel();
                    var mark = Robot(true, false);
                    mark.Margin = new Thickness(0, 0, 11, 0);
                    heading.Children.Add(mark);
                    heading.Children.Add(Text("总 Agent", 16, Ink, true));
                    heading.Children.Add(Text((active.autonomous ? "    自主协作   ·   " : "    多 Agent 协作   ·   ") + (active.changes!=null ? "隔离开发" : live ? "只读执行" : "模拟报告"), 13, Muted));
                    thread.Children.Add(heading);
                    Progress(active);
                    foreach (var transfer in active.tasks.Where(t=>t.handoff!=null)) {
                        var line=Text(Name(transfer)+"    "+HandoffLabel(transfer),13,Accent,true);
                        line.Margin=new Thickness(0,0,0,8);
                        thread.Children.Add(line);
                    }
                    DrawChanges(active,thread);
                    DrawInbox(active,thread,null);
                    if (active.autonomous) foreach (var step in active.tasks.Where(t=>t.coordinator && t.id!=active.finalId)) {
                        if (step.output != null) {
                            thread.Children.Add(Text(Name(step),14,Accent,true));
                            Paragraph(step.output);
                        } else if (step.error != null) Paragraph(step.error,false,true);
                    }
                    var final = active.tasks.FirstOrDefault(t => t.id == active.finalId);
                    if (final != null) {
                        thread.Children.Add(Text(Name(final) + "    ·    " + final.account, 16, Ink, true));
                        Paragraph(final.output);
                        if (active.candidate!=null && !state.archived) {
                            var candidate=ActionButton("审核项目记忆建议  ·  "+active.candidate.topic,
                                ()=>ShowProjectMemory(active.candidate),Tint);
                            candidate.Tag="memory-candidate";
                            candidate.HorizontalAlignment=HorizontalAlignment.Left;
                            thread.Children.Add(candidate);
                        }
                        if (final.evidence != null) Paragraph("报告依据  ·  " + String.Join("、",
                            final.evidence.Select(id=>Name(active.tasks.Single(t=>t.id==id)))));
                        if (!expert && active.messages.Length == 0 && active.account != null && state.busy == null)
                            Suggestions("解释汇总依据", "列出优先级", "给出验收步骤");
                    }
                }
                foreach (Message m in active.messages) {
                    if (m.role != "user" && m.role != "error")
                        thread.Children.Add(Text("Codex   ·   " + active.account, 14, Accent, true));
                    Paragraph(m.text, m.role == "user", m.role == "error");
                }
                if (active.context!=null) thread.Children.Add(Text("上下文  ·  " + ContextSummary(active.context),13,Muted));
                if (active.turnStatus == "uncertain") thread.Children.Add(Text("上次投递结果未知，已暂停发送。", 14, Muted));
                else if (active.waitingForQuota || (active.autonomous && active.status=="running")) {
                    thread.Children.Add(Text(active.waitingForQuota ? "部分任务正在等待账号或可分配额度。其他独立任务可继续执行。" :
                        "协作进行中，取消后将停止后续派发。", 14, Muted));
                    foreach (var waiting in active.tasks.Where(t=>t.status=="ready" && t.allocation!=null))
                        thread.Children.Add(Text(Name(waiting) + "  ·  " + waiting.allocation, 13, Muted));
                    var quotaActions = new WrapPanel();
                    if (live) quotaActions.Children.Add(ActionButton("查看账号额度", () => ShowAccounts(true), Tint));
                    quotaActions.Children.Add(ActionButton("取消协作", () => {
                        if (MessageBox.Show(Window, "取消这次协作，包括其他仍在执行的分支？", "协作控制",
                            MessageBoxButton.OKCancel, MessageBoxImage.Question, MessageBoxResult.Cancel) == MessageBoxResult.OK)
                            Write(new { action = "cancel", active.runId, instance = state.instance, expectedState = active.status,
                                active.planVersion, active.controlSequence });
                    }));
                    thread.Children.Add(quotaActions);
                }
                else if (state.busy == active.id) {
                    var running = new DockPanel();
                    running.Children.Add(Activity());
                    running.Children.Add(Text("正在执行…", 14, Accent));
                    thread.Children.Add(running);
                }
                else if (active.status == "paused") {
                    thread.Children.Add(Text("协作已暂停。核对任务记录后可继续，未确认的执行仍会保留占用。", 14, Muted));
                    if (!state.archived) {
                        var controls = new WrapPanel();
                        foreach (string op in new [] { "resume", "cancel" }) {
                            controls.Children.Add(ActionButton(op == "resume" ? "继续协作" : "取消协作", () => {
                                if (MessageBox.Show(Window, op == "resume" ? "确认继续执行可恢复的任务？" : "确认取消这次协作？",
                                    "协作控制", MessageBoxButton.OKCancel, MessageBoxImage.Question, MessageBoxResult.Cancel) == MessageBoxResult.OK)
                                    Write(new { action = op, active.runId, instance = state.instance, expectedState = active.status,
                                        active.planVersion, active.controlSequence });
                            }, Tint));
                        }
                        thread.Children.Add(controls);
                    }
                }
            }
            RenderPanes(enter);
            DrawPanel();
            if (expert) return;
            if (enter) Reveal(thread);
            if (enter) scroll.ScrollToVerticalOffset(offsets.ContainsKey(ViewKey) ? offsets[ViewKey] : 0);
            else if (bottom) scroll.ScrollToEnd();
            else scroll.ScrollToVerticalOffset(before);
        }

        void Suggestions(params string[] questions)
        {
            if (state.archived) return;
            var wrap = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
            if (route == "new") wrap.HorizontalAlignment = HorizontalAlignment.Center;
            foreach (string question in questions) {
                var chip = ActionButton(CommandLabel("\uE8BD", question), () => {
                    if (input.IsReadOnly) return;
                    input.Focus();
                    string insert = (input.Text.Length == 0 ? "" : "\n") + question;
                    if (input.Text.Length + insert.Length > input.MaxLength) {
                        Error("输入内容过长，请缩短草稿后再添加。");
                        return;
                    }
                    input.AppendText(insert);
                    input.CaretIndex = input.Text.Length;
                }, "White", Line);
                chip.Foreground = Color(Accent);
                chip.FontSize = 13;
                chip.Margin = new Thickness(0, 4, 8, 0);
                chip.ToolTip = "填入输入框，可编辑后发送";
                chip.Tag = "suggest-" + question;
                wrap.Children.Add(chip);
            }
            thread.Children.Add(wrap);
        }

        void Progress(Session s)
        {
            var list = new StackPanel();
            var header = new DockPanel { Margin = new Thickness(0, 0, 0, 5) };
            var final = s.tasks.FirstOrDefault(t => t.id == s.finalId);
            if (final != null && final.inputs != null && final.inputs.Length > 0 && s.status == "completed" &&
                final.inputs.All(source => s.tasks.Any(t => t.id == source.id && t.dispatchId == source.dispatchId))) {
                reviewButton = ActionButton(CommandLabel("\uE768", "回顾交接"), ToggleReview, Tint);
                reviewButton.Tag = "review";
                reviewButton.Visibility = Show(!collapsed);
                reviewButton.ToolTip = "依次查看汇总任务收到的报告和最终结果，不会重新运行任务";
                reviewButton.Foreground = Color(Accent);
                reviewButton.FontSize = 13;
                DockPanel.SetDock(reviewButton, Dock.Right);
                header.Children.Add(reviewButton);
            }
            var taskList = new StackPanel { Visibility = Show(!collapsed) };
            int done = s.tasks.Count(t => t.status == "completed");
            string title = "协作进度     " + done + " / " + s.tasks.Length + (s.autonomous ? " 步完成" : " 已交付");
            var toggle = new Button { Content = CommandLabel(collapsed ? "\uE76C" : "\uE70D", title) };
            toggle.Click += delegate {
                StopReview();
                collapsed = !collapsed;
                taskList.Visibility = Show(!collapsed);
                if (reviewButton != null) reviewButton.Visibility = Show(!collapsed);
                toggle.Content = CommandLabel(collapsed ? "\uE76C" : "\uE70D", title);
                if (!collapsed) Reveal(taskList);
            };
            toggle.HorizontalContentAlignment = HorizontalAlignment.Left;
            toggle.FontWeight = FontWeights.SemiBold;
            toggle.Tag = "progress";
            header.Children.Add(toggle);
            list.Children.Add(header);
            var track = new Grid { Margin = new Thickness(10, 4, 10, 7), Height = 4 };
            track.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(done, GridUnitType.Star) });
            track.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(s.tasks.Length - done, GridUnitType.Star) });
            var rail = new Border { Background = Color("#DFEBE8"), CornerRadius = new CornerRadius(2) };
            Grid.SetColumnSpan(rail, 2);
            track.Children.Add(rail);
            track.Children.Add(new Border { Background = Color("#24B48B"), CornerRadius = new CornerRadius(2) });
            list.Children.Add(track);
            for (int i = 0; i < s.tasks.Length; i++) {
                Work t = s.tasks[i];
                var row = new DockPanel();
                bool complete = t.status == "completed";
                string color = complete ? Green : t.status == "failed" ? "#AE3830" : t.status == "running" ? Accent : Muted;
                var arrow = new TextBlock { FontFamily = new FontFamily("Segoe MDL2 Assets"), Text = "\uE76C", FontSize = 11,
                    VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 0, 0), Foreground = Color(Muted) };
                DockPanel.SetDock(arrow, Dock.Right);
                row.Children.Add(arrow);
                var status = Card(Text((complete ? "✓  " : "") + Status(t), 12, color, true),
                    complete ? "#E2F7EF" : "#F5F8F7", "Transparent", 0, 12);
                status.Padding = new Thickness(8, 2, 8, 2);
                status.VerticalAlignment = VerticalAlignment.Center;
                DockPanel.SetDock(status, Dock.Right);
                row.Children.Add(status);
                if (t.status == "running") {
                    var pulse = Activity();
                    DockPanel.SetDock(pulse, Dock.Right);
                    row.Children.Add(pulse);
                }
                var badge = Card(Center((i + 1).ToString("00"), 12, Accent, true), Tint, "Transparent", 2, 7);
                badge.Width = 30;
                badge.VerticalAlignment = VerticalAlignment.Center;
                badge.Margin = new Thickness(0, 0, 12, 0);
                row.Children.Add(badge);
                var name = Text(Name(t), 14, Ink, true);
                name.MinWidth = 76;
                name.MaxWidth = 175;
                name.Margin = new Thickness(0,0,12,0);
                name.TextWrapping = TextWrapping.NoWrap;
                name.TextTrimming = TextTrimming.CharacterEllipsis;
                row.Children.Add(name);
                row.Children.Add(Text(t.account, 13, Muted));
                var target = s.cluster.roles.Single(r => r.taskId == t.id);
                var button = ActionButton(row, () => { drawer = "tasks"; Layout(); SelectRole(target); });
                button.Tag = "task-" + t.id;
                button.ToolTip = "查看" + Name(t) + "的报告和派发记录";
                button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                button.Margin = new Thickness(0, 2, 0, 0);
                button.Padding = new Thickness(9, 8, 9, 8);
                rows.Add(target.roleId, button);
                taskList.Children.Add(button);
            }
            list.Children.Add(taskList);
            if (reviewButton != null) {
                reviewCaption = Text("", 13, Accent);
                reviewCaption.Margin = new Thickness(10, 10, 10, 4);
                reviewCaption.Visibility = Visibility.Collapsed;
                reviewCaption.TextTrimming = TextTrimming.CharacterEllipsis;
                reviewCaption.MaxHeight = reviewCaption.LineHeight * 2;
                list.Children.Add(reviewCaption);
            }
            var box = Card(list, "White", Line, 10, 16);
            box.Margin = new Thickness(0, 16, 0, 24);
            thread.Children.Add(box);
        }

        // Walk the final report's recorded inputs. This never dispatches work or changes a task status.
        void ToggleReview()
        {
            if (review.IsEnabled) { StopReview(); return; }
            var final = Active.tasks.Single(t => t.id == Active.finalId);
            reviewSteps = final.inputs.Select(source => Active.tasks.Single(t => t.id == source.id)).Where(t=>!t.coordinator)
                .Concat(new[] { final }).ToArray();
            reviewIndex = 0;
            drawer = "cluster";
            Layout();
            review.Start();
            AdvanceReview(null, EventArgs.Empty);
        }

        void StopReview(bool redraw = true)
        {
            if (!review.IsEnabled) return;
            review.Stop();
            reviewSteps = null;
            reviewCaption.Visibility = Visibility.Collapsed;
            reviewButton.Content = CommandLabel("\uE768", "回顾交接");
            if (redraw) DrawPanel();
        }

        void AdvanceReview(object sender, EventArgs e)
        {
            if (reviewIndex == reviewSteps.Length) { StopReview(); return; }
            var step = reviewSteps[reviewIndex++];
            reviewButton.Content = CommandLabel("\uE71A", "停止回顾  " + reviewIndex + "/" + reviewSteps.Length);
            var final = reviewSteps.Last();
            reviewCaption.Text = (step == final ? "最终报告" : Name(step) + "  →  " + Name(final)) + "    " + step.output;
            reviewCaption.Visibility = Visibility.Visible;
            Reveal(reviewCaption);
            var role = Active.cluster.roles.Single(r => r.taskId == step.id);
            selections[route] = role.roleId;
            flowTime.Restart();
            DrawPanel();
            reviewCaption.UpdateLayout();
            reviewCaption.BringIntoView();
        }

        // All segments use the same two-second cycle, even after a snapshot redraws the tree.
        DoubleAnimationUsingKeyFrames Flow(double from, double to, double begin, double peak, double end)
        {
            var animation = new DoubleAnimationUsingKeyFrames {
                Duration = TimeSpan.FromSeconds(2), RepeatBehavior = RepeatBehavior.Forever,
                BeginTime = TimeSpan.FromMilliseconds(-(flowTime.ElapsedMilliseconds % 2000))
            };
            animation.KeyFrames.Add(new LinearDoubleKeyFrame(from, TimeSpan.Zero));
            animation.KeyFrames.Add(new LinearDoubleKeyFrame(from, TimeSpan.FromSeconds(begin)));
            animation.KeyFrames.Add(new LinearDoubleKeyFrame(to, TimeSpan.FromSeconds(peak)));
            if (end > peak) animation.KeyFrames.Add(new LinearDoubleKeyFrame(from, TimeSpan.FromSeconds(end)));
            return animation;
        }

        Grid Link(bool lit, int height, double begin, double end)
        {
            var link = new Grid { Height = height, IsHitTestVisible = false };
            link.Children.Add(new Border { Width = 2, Background = Color(lit ? "#80CBB8" : "#D6E5E1") });
            if (!lit || motionPaused || !SystemParameters.ClientAreaAnimation) return link;
            var motion = new TranslateTransform();
            var beam = new LinearGradientBrush {
                StartPoint = new Point(0, 0), EndPoint = new Point(0, 1), RelativeTransform = motion
            };
            beam.GradientStops.Add(new GradientStop(System.Windows.Media.Color.FromArgb(0, 0, 123, 103), 0));
            beam.GradientStops.Add(new GradientStop(System.Windows.Media.Color.FromRgb(0, 123, 103), .73));
            beam.GradientStops.Add(new GradientStop(System.Windows.Media.Color.FromRgb(34, 194, 150), .9));
            beam.GradientStops.Add(new GradientStop(System.Windows.Media.Color.FromArgb(0, 34, 194, 150), 1));
            motion.BeginAnimation(TranslateTransform.YProperty, Flow(-1, 1, begin, end, end));
            link.Children.Add(new Border { Width = 4, Background = beam });
            return link;
        }

        StackPanel ContextLabel(string caption, bool lit)
        {
            var label = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center,
                Orientation = expert ? Orientation.Horizontal : Orientation.Vertical };
            var wave = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center, Height = 15, Margin = new Thickness(0, 0, expert ? 7 : 0, 0) };
            foreach (int h in new[] { 8, 14, 7, 12, 9 }) {
                var bar = new Border { Height = h, Width = 3, CornerRadius = new CornerRadius(2),
                    Background = Color(lit ? Accent : "#ABC0B9"), Margin = new Thickness(1, 0, 1, 0) };
                if (lit && !motionPaused && SystemParameters.ClientAreaAnimation)
                    bar.BeginAnimation(FrameworkElement.HeightProperty, Flow(4, h, .3, .5 + wave.Children.Count * .1, 1.14));
                wave.Children.Add(bar);
            }
            label.Children.Add(wave);
            label.Children.Add(Center(caption, 13, lit ? Accent : Muted, lit));
            return label;
        }

        Grid WorkerIcon(bool lit, bool chosen)
        {
            int size = expert ? 38 : 56;
            var icon = new Grid { Width = size, Height = size };
            if (lit) {
                var halo = new Ellipse { Fill = Color("#34C499"), Opacity = .22 };
                icon.Children.Add(halo);
                if (!motionPaused && SystemParameters.ClientAreaAnimation) {
                    var scale = new ScaleTransform();
                    halo.RenderTransformOrigin = new Point(.5, .5);
                    halo.RenderTransform = scale;
                    halo.BeginAnimation(UIElement.OpacityProperty, Flow(.06, .42, 1.26, 1.5, 1.96));
                    scale.BeginAnimation(ScaleTransform.ScaleXProperty, Flow(.85, 1.23, 1.26, 1.68, 2));
                    scale.BeginAnimation(ScaleTransform.ScaleYProperty, Flow(.85, 1.23, 1.26, 1.68, 2));
                }
            }
            if (chosen) icon.Children.Add(new Ellipse { Stroke = Color(Accent), StrokeThickness = 1 });
            var robot = Robot(false, lit);
            robot.Width = robot.Height = size - 8;
            icon.Children.Add(robot);
            return icon;
        }

        static Border Robot(bool root, bool lit)
        {
            var path = new System.Windows.Shapes.Path {
                Data = Geometry.Parse("M5 7 H19 Q21 7 21 9 V18 Q21 20 19 20 H5 Q3 20 3 18 V9 Q3 7 5 7 Z M12 7 V3 M10 3 H14 M0 12 V16 M24 12 V16 M8 11 V14 M16 11 V14 M10 17 H14"),
                Stroke = Color(root ? "White" : lit ? Accent : "#78938B"), StrokeThickness = 1.65,
                Stretch = Stretch.Uniform, Width = 20, Height = 20, HorizontalAlignment = HorizontalAlignment.Center
            };
            var box = Card(path, root ? Accent : "White", root ? "Transparent" : lit ? Accent : "#BAD3CB", 0, 30);
            box.Width = box.Height = 34;
            box.HorizontalAlignment = HorizontalAlignment.Center;
            return box;
        }

        static string InstanceStatus(Role role)
        {
            switch (role.state) {
                case "bound": return "已绑定";
                case "starting": return "启动中";
                case "active": return "执行中";
                case "draining": return "收尾中";
                case "uncertain": return "待核对";
                case "stopped": return "已结束";
                default: return "未派发";
            }
        }

        void SelectRole(Role role)
        {
            StopReview(false);
            selections[route] = role.roleId;
            DrawPanel();
            if (drawer == "tasks") Reveal(panel);
        }

        Button Node(UIElement content, Role role, bool slot, bool lit)
        {
            bool chosen = selections[route] == role.roleId;
            bool node = !slot || role.kind == "coordinator";
            var button = ActionButton(content, () => {
                if (expert) {
                    SelectConversation(role.kind == "worker" ? Active.tasks.Single(t => t.id == role.taskId) : null);
                } else if (Active.autonomous && role.kind=="coordinator") {
                    drawer = "tasks";
                    Layout();
                    var latest = Active.tasks.Last(t=>t.coordinator && t.status!="pending");
                    SelectRole(Active.cluster.roles.Single(r=>r.taskId==latest.id));
                } else SelectRole(role);
            },
                node ? "Transparent" : lit ? Tint : "#F3F7F6",
                node ? "Transparent" : chosen ? Accent : "Transparent");
            button.Padding = new Thickness(2, 5, 2, 5);
            button.Margin = new Thickness(3, 0, 3, 0);
            button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            button.Tag = (slot ? "context-" : "agent-") + role.roleId;
            System.Windows.Automation.AutomationProperties.SetItemStatus(button,
                lit ? (review.IsEnabled ? "回顾中" : "执行中") : "");
            return button;
        }

        void DrawPanel()
        {
            panel.Children.Clear();
            foreach (var row in rows.Values) row.Background = Brushes.Transparent;
            if (Active == null || Active.tasks == null || drawer == "") { flowTime.Reset(); return; }
            Cluster cluster = Active.cluster;
            if (cluster == null || cluster.projectId != state.projectId || cluster.runId != Active.id) return;
            Role coordinator = cluster.roles.Single(r => r.kind == "coordinator");
            Role[] workers = cluster.roles.Where(r => r.kind == "worker" || (drawer == "tasks" && r.kind == "decision")).ToArray();
            var byId = Active.tasks.ToDictionary(t => t.id);
            var tasks = workers.Select(w => byId[w.taskId]).ToArray();
            string selectedId;
            if (!selections.TryGetValue(route, out selectedId) || !cluster.roles.Any(r => r.roleId == selectedId)
                || (drawer == "tasks" && selectedId == coordinator.roleId))
                selectedId = (workers.FirstOrDefault(w => w.taskId == Active.finalId) ?? workers.FirstOrDefault() ?? coordinator).roleId;
            selections[route] = selectedId;
            Button selectedRow;
            if (rows.TryGetValue(selectedId, out selectedRow)) {
                selectedRow.Background = Color("#E6F5EF");
                if (review.IsEnabled) Reveal(selectedRow);
            }
            int selected = Array.FindIndex(workers, w => w.roleId == selectedId);
            Label("PanelTitle").Text = drawer == "cluster" ? "agent集群" : "任务详情";
            Label("PanelStatus").Visibility = Show(drawer == "tasks");
            Label("PanelStatus").Text = cluster.activeCount > 0 ? cluster.activeCount + " 个执行中" :
                Active.status == "completed" ? "✓  协作完成" : workers.Length + " 个 Worker";
            Label("PanelStatus").Foreground = Color(cluster.activeCount > 0 ? Accent : Active.status == "completed" ? Green : Muted);
            Find<ScrollViewer>("PanelScroll").ScrollToTop();
            if (drawer == "tasks") { flowTime.Reset(); Details(tasks, workers, selected); return; }
            int start = Math.Max(selected, 0) / 3 * 3;
            int count = Math.Min(3, tasks.Length - start);
            if (tasks.Length > 3) {
                var pager = new UniformGrid { Columns = 3, Margin = new Thickness(0, 6, 0, 0) };
                var prev = ActionButton("上一组", () => SelectRole(workers[start - 3]));
                var next = ActionButton("下一组", () => SelectRole(workers[start + 3]));
                prev.IsEnabled = start > 0;
                next.IsEnabled = start + 3 < tasks.Length;
                pager.Children.Add(prev);
                pager.Children.Add(Center((start + 1) + "–" + (start + count) + " / " + tasks.Length));
                pager.Children.Add(next);
                panel.Children.Add(pager);
            }
            bool[] lit = workers.Select(w => review.IsEnabled ? w.roleId == selectedId :
                !disconnected && w.state == "active").ToArray();
            bool any = lit.Any(on => on);
            if (any) flowTime.Start();
            else flowTime.Reset();

            var root = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center,
                Orientation = expert ? Orientation.Horizontal : Orientation.Vertical };
            var mark = Robot(true, false);
            mark.Width = mark.Height = expert ? 30 : 50;
            root.Children.Add(mark);
            var title = Text("总 Agent", 14, Ink, true);
            title.Margin = expert ? new Thickness(8, 0, 0, 0) : new Thickness(0, 4, 0, 0);
            root.Children.Add(title);
            var rootButton = Node(root, coordinator, false, any || (!disconnected && coordinator.state == "running"));
            var rootMove=Active.tasks.LastOrDefault(t=>t.coordinator && t.handoff!=null);
            if (rootMove!=null) rootButton.ToolTip=HandoffLabel(rootMove);
            rootButton.Padding = new Thickness(4, 0, 4, 0);
            rootButton.HorizontalAlignment = HorizontalAlignment.Center;
            panel.Children.Add(rootButton);
            if (count == 0) return;
            panel.Children.Add(Link(any, expert ? 14 : 75, 0, .68));

            // Both rows share the same outside inset, including the context frame's 1px stroke.
            var mem = new StackPanel();
            var header = Node(Center("工作区上下文", 13, Muted, true), coordinator, true, any);
            header.Padding = new Thickness(2, 0, 2, 0);
            header.HorizontalAlignment = HorizontalAlignment.Center;
            mem.Children.Add(header);
            var slots = new UniformGrid { Columns = count };
            var workerGrid = new UniformGrid { Columns = count, Margin = new Thickness(7, 0, 7, 0) };
            for (int n = 0; n < count; n++) {
                int i = start + n;
                var role = workers[i];
                var usage = tasks[i].context;
                var context = Node(ContextLabel("上下文 " + (i + 1), lit[i]), role, true, lit[i]);
                context.Height = expert ? 30 : 50;
                context.Padding = new Thickness(1, 0, 1, 0);
                context.ToolTip = Name(tasks[i]) + "\n" + ContextSummary(usage);
                if (tasks[i].handoff!=null) context.ToolTip+="\n"+HandoffLabel(tasks[i]);
                if (lit[i] && !motionPaused && SystemParameters.ClientAreaAnimation) {
                    var tint = new SolidColorBrush(System.Windows.Media.Color.FromRgb(167, 232, 209));
                    tint.BeginAnimation(Brush.OpacityProperty, Flow(.24, .85, .38, .76, 1.24));
                    context.Background = tint;
                }
                slots.Children.Add(context);
                var worker = new StackPanel();
                worker.Children.Add(Link(lit[i], expert ? 18 : 84, .84, 1.72));
                var icon = new StackPanel();
                icon.Children.Add(WorkerIcon(lit[i], selected == i));
                icon.Children.Add(Center(WorkerName(tasks[i]), 13, lit[i] ? Accent : Muted, selected == i || lit[i]));
                var button = Node(icon, role, false, lit[i]);
                button.Padding = new Thickness(0);
                button.Margin = new Thickness(2, -2, 2, 0);
                button.ToolTip = Name(tasks[i]) + (tasks[i].handoff==null ? "" : "\n"+HandoffLabel(tasks[i]));
                worker.Children.Add(button);
                workerGrid.Children.Add(worker);
            }
            mem.Children.Add(slots);
            var module = Card(mem, "White", "#CFE4DD", 6, 16);
            module.Padding = expert ? new Thickness(6, 1, 6, 6) : new Thickness(6, 9, 6, 14);
            var lanes = new StackPanel { MaxWidth = 920 };
            lanes.Children.Add(module);
            lanes.Children.Add(workerGrid);
            panel.Children.Add(lanes);
        }

        void Field(string title, string value)
        {
            panel.Children.Add(Text(title, 14, Ink, true));
            var body = new TextBox { Text = value, FontSize = 13, IsReadOnly = true, BorderThickness = new Thickness(0),
                Background = Brushes.Transparent, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 14), Foreground = Color("#5E7377") };
            panel.Children.Add(body);
        }

        void DependencyGraph(Work[] tasks, Role[] roles, Work task)
        {
            var upstream=tasks.Where(t=>task.dependsOn.Contains(t.id)).ToArray();
            var downstream=tasks.Where(t=>t.dependsOn.Contains(task.id)).ToArray();
            if (upstream.Length+downstream.Length==0) return;
            var graph=new StackPanel();
            graph.Children.Add(Text("任务依赖    ·    "+upstream.Length+" 个输入，"+downstream.Length+" 个下游",13,Muted));
            Action<Work[]> level=group=>{
                var nodes=new WrapPanel {HorizontalAlignment=HorizontalAlignment.Center};
                foreach (var node in group) {
                    var role=roles.Single(r=>r.taskId==node.id);
                    var chip=ActionButton(node.id,()=>SelectRole(role),"White",Line);
                    chip.Tag="dependency-"+node.id;
                    chip.ToolTip=Name(node)+"  ·  "+Status(node);
                    chip.Margin=new Thickness(2);
                    chip.Padding=new Thickness(7,4,7,4);
                    nodes.Children.Add(chip);
                }
                graph.Children.Add(nodes);
            };
            if (upstream.Length>0) {
                level(upstream);
                graph.Children.Add(Center("↓",14,Accent));
            }
            graph.Children.Add(Card(Center(task.id+"   ·   "+Status(task),13,Accent,true),Tint,Line,6,10));
            if (downstream.Length>0) {
                graph.Children.Add(Center("↓",14,Accent));
                level(downstream);
            }
            panel.Children.Add(Card(graph,"#F5F8F7",Line,10,16));
        }

        void Details(Work[] tasks, Role[] workers, int selected)
        {
            var chooser = new ComboBox { ItemsSource = tasks.Select(Name).ToList(), SelectedIndex = selected,
                Margin = new Thickness(0, 12, 0, 12), Padding = new Thickness(6) };
            chooser.SelectionChanged += delegate { if (chooser.SelectedIndex >= 0) SelectRole(workers[chooser.SelectedIndex]); };
            panel.Children.Add(chooser);
            var task = tasks[selected];
            var role = workers[selected];
            DependencyGraph(tasks,workers,task);
            if (Active.changes!=null) {
                var item=Active.changes.items.FirstOrDefault(i=>i.task==task.id);
                if (item!=null) Field("独立工作区",item.repo+"  ·  "+item.file+"  ·  "+ChangeState(item.state)+"\n"+item.path);
            }
            Field("交付报告", task.output ?? "暂无报告");
            Field("计划账号", task.agent + "  ·  " + task.account + "  ·  " + Status(task));
            if (task.handoff!=null) Field("执行者接替",HandoffLabel(task)+"\n"+
                (task.handoff.progressVersion.HasValue ? "共享进度 v"+task.handoff.progressVersion : "依据平台已确认记录恢复")+
                (task.coordinator ? "  ·  协调权版本 "+task.handoff.epoch : ""));
            if (task.review!=null) Field("复核方式",task.review=="resolve" ? "交叉核对两份报告" : "独立核查，不接收同批报告");
            if (task.estimate!=null) Field("总 Agent 估计（百分点）",Windows(task.estimate));
            if (task.replyTo!=null) DrawInbox(Active,panel,Active.inbox.Single(m=>m.id==task.replyTo).taskId);
            if (task.context!=null) Field("mem 上下文  ·  第 " + task.context.generation + " 代", ContextSummary(task.context));
            if (task.allocation != null) Field(task.automatic ? "项目池分配依据" : "等待原因", task.allocation);
            ShowCosts(task);
            Field("任务要求", task.coordinator ? Active.goal : task.title ?? task.prompt);
            if (task.acceptance!=null) {
                Field("验收标准",task.acceptance);
                Field("交付物",task.deliverable);
            }
            if (task.evidence!=null) Field("交付依据",String.Join("、",task.evidence));
            Field("直接依赖", task.dependsOn.Length == 0 ? "无" : String.Join("、", task.dependsOn));
            if (task.blockedBy != null) Field("受阻于", String.Join("、", task.blockedBy));
            if (task.error != null) Field("执行异常", task.error);
            Field("角色", role.roleId + "    ·    " + InstanceStatus(role));
            Field("派发 ID", task.dispatchId ?? "未派发");
            foreach (var item in role.history.Reverse()) {
                string summary = "实例  " + item.agentId + "\n派发  " + item.dispatchId;
                if (item.sessionId != null) summary += "\n会话  " + item.sessionId + " · 第 " + item.generation + " 代";
                if (item.reportVersion != null) summary += "\n交付报告  v" + item.reportVersion;
                if (item.endedAt != null) summary += "\n结束  " + item.endedAt;
                if (item.stopReason != null) summary += "\n记录  " + StopReason(item.stopReason);
                Field((item.endedAt == null ? "当前实例" : "历史实例") + "    ·    " + item.account, summary);
            }
            if (task.inputs == null) return;
            foreach (var entry in task.inputs) {
                var source = tasks.First(x => x.id == entry.id);
                Field("输入报告 · " + source.id, entry.dispatchId + "\n" + (source.output ?? "本轮结束后可查看"));
            }
        }

        static string StopReason(string reason)
        {
            switch (reason) {
                case "execution-ended": return "执行结束";
                case "handoff-stopped": return "已停止并交出执行权";
                case "not-started": return "未能启动";
                case "cancelled-before-start": return "启动前取消";
                case "operator-confirmed": return "已人工确认停止";
                case "exit-unconfirmed": return "退出未确认";
                case "start-unconfirmed": return "启动未确认";
                case "host-restart": return "主机重启后待核对";
                default: return reason;
            }
        }
    }
}
