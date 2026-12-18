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
using System.Windows.Shapes;
using Path = System.IO.Path;

[assembly: AssemblyTitle("NexCode")]
[assembly: AssemblyProduct("NexCode")]

namespace NexCode
{
    sealed class Client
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
        int selected;
        bool pending, disconnected, hideNav, moving;
        const string Ink = "#252529", Muted = "#73737B", Violet = "#6445AB", Line = "#E5E5EB";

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
            Window.Title = "NexCode  ·  " + (live ? "Codex 只读" : "离线演示");
            input = Find<TextBox>("Input");
            accounts = Find<ComboBox>("Accounts");
            thread = Find<StackPanel>("Thread");
            panel = Find<StackPanel>("Panel");
            scroll = Find<ScrollViewer>("ChatScroll");
            Button("Mode").Content = live ? "打开离线演示" : "打开 Codex 模式…";
            Button("Mode").Click += delegate { Open(!live, !live); };
            Button("OpenProject").Click += delegate { Open(live, true); };
            Button("ToggleNav").Click += delegate {
                if (drawer != "" && Active != null && Active.tasks != null && Window.ActualWidth < 1120) {
                    drawer = "";
                    hideNav = false;
                } else hideNav = !hideNav;
                Layout();
            };
            Button("NewChat").Click += delegate { Navigate("new"); };
            Button("NewRun").Click += delegate { Navigate("plan"); };
            Button("Cluster").Click += delegate { Toggle("cluster"); };
            Button("Tasks").Click += delegate { Toggle("tasks"); };
            Button("ClosePanel").Click += delegate { Toggle(""); };
            Button("Send").Click += delegate { Submit(); };
            var filter = Find<TextBox>("Filter");
            Button("Search").Click += delegate {
                filter.Visibility = Show(filter.Visibility != Visibility.Visible);
                if (filter.Visibility == Visibility.Visible) filter.Focus();
                else filter.Clear();
            };
            filter.TextChanged += delegate { History(); };
            input.TextChanged += delegate { UpdateSend(); };
            input.PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Key != Key.Return || Keyboard.Modifiers != ModifierKeys.None) return;
                e.Handled = true;
                Submit();
            };
            Window.PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Key == Key.Escape) Toggle("");
            };
            Window.SizeChanged += delegate { Layout(); };
            Window.Closed += delegate { runtime.Dispose(); };
            Layout();
            UpdateSend();
            runtime = new Runtime(home, project, live, plan, Window.Dispatcher, Receive, testHome);
        }

        void Open(bool useLive, bool choose)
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
            if (plan != null) args += " --plan \"" + Path.GetFullPath(plan) + "\"";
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
            if (route == "") return;
            drafts[route] = input.Text;
            offsets[route] = scroll.VerticalOffset;
        }

        void Navigate(string target)
        {
            if (state == null || disconnected || pending || moving) return;
            Save();
            Error(null);
            if (target == "plan" || target == "new") {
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
            if (reply.fatal != null || reply.error != null) {
                disconnected = reply.fatal != null;
                moving = pending = false;
                if (disconnected) Label("Service").Text = "Runtime 已断开";
                Error(reply.fatal ?? reply.error);
                UpdateSend();
                return;
            }
            if (reply.accepted != null) {
                drafts[route] = "";
                input.Clear();
                return;
            }
            bool enter = state == null || moving || pending;
            bool sent = pending;
            state = reply.state;
            if (enter) {
                string next = state.session == null ? "plan" : state.session.id;
                if (route != next) { selected = 0; drawer = "cluster"; }
                route = next;
            }
            moving = pending = false;
            Render(enter);
            if (sent) scroll.ScrollToEnd();
        }

        void UpdateSend()
        {
            bool locked = disconnected || moving || pending || state == null;
            bool ready = state != null && (route == "new" || route == "plan" || state.busy == null);
            bool usable = route == "new" || route == "plan" || (state != null && state.session != null && state.session.account != null);
            input.IsReadOnly = locked || (!usable && ready);
            Button("Send").IsEnabled = !locked && usable && ready && !String.IsNullOrWhiteSpace(input.Text);
            Label("Hint").Visibility = Show(input.Text.Length == 0);
        }

        void Submit()
        {
            if (!Button("Send").IsEnabled) return;
            Error(null);
            bool fresh = route == "new" || route == "plan";
            pending = true;
            UpdateSend();
            Write(new {
                action = "submit", kind = route == "plan" ? "run" : "chat",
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
            bool right = hasTasks && drawer != "";
            double width = Window.ActualWidth > 0 ? Window.ActualWidth : Window.Width;
            Find<ColumnDefinition>("PanelWidth").Width = new GridLength(right ? (width < 1200 ? 330 : 380) : 0);
            Find<ColumnDefinition>("NavWidth").Width = new GridLength(hideNav || (right && width < 1120) ? 0 : 234);
            Button("Cluster").Visibility = Button("Tasks").Visibility = Show(hasTasks);
            Button("Cluster").Background = Color(drawer == "cluster" ? "#EEEEF2" : "#FFFFFF");
            Button("Tasks").Background = Color(drawer == "tasks" ? "#EEEEF2" : "#FFFFFF");
        }

        void Toggle(string next)
        {
            drawer = drawer == next ? "" : next;
            Layout();
            DrawPanel();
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

        static string Name(Work t)
        {
            switch (t.id) {
                case "architecture": return "架构审查";
                case "testing": return "测试审查";
                case "lead": return "结果汇总";
                default: return t.id;
            }
        }

        static string Status(Work t)
        {
            switch (t.status) {
                case "pending": return "待派发";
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
            string filter = Find<TextBox>("Filter").Text;
            foreach (var session in state.sessions) {
                if (session.title.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                var txt = Text((session.kind == "run" ? "⑂   " : "◦   ") + session.title, 13);
                txt.TextWrapping = TextWrapping.NoWrap;
                txt.TextTrimming = TextTrimming.CharacterEllipsis;
                var item = ActionButton(txt, () => Navigate(session.id), session.id == route ? "#E7E7EB" : "#00FFFFFF");
                item.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                item.ToolTip = session.title;
                list.Children.Add(item);
            }
        }

        void Paragraph(string message, bool user = false, bool error = false)
        {
            if (user) {
                var bubble = Card(Text(message, 15), "#F3F3F5", "#F3F3F5", 13, 16);
                bubble.HorizontalAlignment = HorizontalAlignment.Right;
                bubble.Margin = new Thickness(35, 0, 0, 20);
                thread.Children.Add(bubble);
            } else {
                thread.Children.Add(new TextBox {
                    Text = message, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, FontSize = 15,
                    BorderThickness = new Thickness(0), Background = Brushes.Transparent, IsReadOnlyCaretVisible = false,
                    Foreground = Color(error ? "#AC3424" : Ink), Margin = new Thickness(0, 6, 0, 20)
                });
            }
        }

        void Render(bool enter)
        {
            Session active = Active;
            double before = scroll.VerticalOffset;
            bool bottom = scroll.ScrollableHeight - before < 8;
            if (enter) {
                input.Text = drafts.ContainsKey(route) ? drafts[route] : "";
                input.CaretIndex = input.Text.Length;
            }
            Label("Project").Text = state.project;
            Label("Project").ToolTip = project;
            Label("Heading").Text = active != null ? active.title : (route == "new" ? "新对话" : "新建协作");
            Label("Heading").ToolTip = Label("Heading").Text;
            Label("Service").Text = state.busy != null ? "●   Runtime 执行中" : "●   本地 Runtime 已连接";
            Label("Service").Foreground = Color("#197051");
            Label("ModeTag").Text = live ? "将消耗额度" : "离线演示";
            Label("ModeTag").Foreground = Color(live ? "#A75811" : Muted);
            Label("Footer").Text = "本机保存   ·   关窗后任务继续运行     " + project;
            if (accounts.ItemsSource == null) { accounts.ItemsSource = state.accounts; accounts.SelectedIndex = 0; }
            accounts.Visibility = Show(route == "new");
            Label("Target").Text = route == "plan" ? "多 Agent 协作" : route == "new" ? "Codex" :
                active.account != null ? "Codex  ·  " + active.account : "协作记录";
            Label("Hint").Text = route == "plan" ? "输入本次协作目标…" : route == "new" || active.tasks == null ?
                "向 Codex 发送消息…" : active.account != null ? "针对最终报告追问…" :
                active.status == "running" ? "正在执行计划…" : "没有可追问的单一最终报告";
            Layout();
            UpdateSend();
            History();
            thread.Children.Clear();
            if (route == "new") {
                var title = Center("今天想做什么？", 26, Ink, true);
                title.Margin = new Thickness(0, 125, 0, 8);
                thread.Children.Add(title);
                thread.Children.Add(Center("选择一个账号开始只读对话，或新建多 Agent 协作。", 14, Muted));
            } else if (route == "plan") {
                thread.Children.Add(Text("核对协作计划", 22, Ink, true));
                Paragraph("输入的目标会追加到每项任务。跨账号依赖会把报告交给下游账号。");
                foreach (Work t in state.plan) {
                    thread.Children.Add(Text(Name(t) + "    ·    " + t.agent + " / " + t.account, 15, Ink, true));
                    Paragraph(t.prompt + "\n上游报告    " + (t.dependsOn.Length == 0 ? "无" : String.Join("、", t.dependsOn)));
                }
            } else {
                if (active.tasks != null) {
                    Paragraph(active.goal, true);
                    thread.Children.Add(Text("Runtime   ·   " + active.tasks.Length + " 项任务   ·   " + (live ? "只读执行" : "模拟报告"), 13, Muted));
                    Progress(active);
                    var final = active.tasks.FirstOrDefault(t => t.id == active.finalId);
                    if (final != null) {
                        thread.Children.Add(Text(Name(final) + "    ·    " + final.account, 15, Ink, true));
                        Paragraph(final.output);
                    }
                }
                foreach (Message m in active.messages) Paragraph(m.text, m.role == "user", m.role == "error");
                if (active.turnStatus == "uncertain") thread.Children.Add(Text("上次投递结果未知，已暂停发送。", 14, Muted));
                else if (state.busy == active.id) thread.Children.Add(Text("正在执行…", 14, Muted));
                else if (active.status == "paused") thread.Children.Add(Text("已暂停，请通过 CLI 核对后继续。", 14, Muted));
            }
            DrawPanel();
            if (enter) scroll.ScrollToVerticalOffset(offsets.ContainsKey(route) ? offsets[route] : 0);
            else if (bottom) scroll.ScrollToEnd();
            else scroll.ScrollToVerticalOffset(before);
        }

        void Progress(Session s)
        {
            var list = new StackPanel();
            var title = Text("协作进度      " + s.tasks.Count(t => t.status == "completed") + " / " + s.tasks.Length + " 已交付", 14, Ink, true);
            title.Margin = new Thickness(10, 7, 0, 9);
            list.Children.Add(title);
            list.Children.Add(new Separator());
            for (int i = 0; i < s.tasks.Length; i++) {
                int index = i;
                Work t = s.tasks[i];
                var row = new DockPanel();
                bool done = t.status == "completed";
                string color = done ? "#187955" : t.status == "failed" ? "#AA3628" : Muted;
                var status = Text(Status(t) + "   ›", 13, color);
                DockPanel.SetDock(status, Dock.Right);
                row.Children.Add(status);
                row.Children.Add(Text(done ? "✓   " : "○   ", 15, color));
                row.Children.Add(Text(Name(t) + "     " + t.account));
                var button = ActionButton(row, () => { selected = index; drawer = "tasks"; Layout(); DrawPanel(); });
                button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                list.Children.Add(button);
            }
            var box = Card(list, "White", Line, 6, 14);
            box.Margin = new Thickness(0, 12, 0, 24);
            thread.Children.Add(box);
        }

        static Border Stem(int height)
        {
            return new Border { Width = 1.5, Height = height, Background = Color("#B6A4DE") };
        }

        static Border Robot(bool root, bool chosen)
        {
            var path = new System.Windows.Shapes.Path {
                Data = Geometry.Parse("M5 7 H19 Q21 7 21 9 V18 Q21 20 19 20 H5 Q3 20 3 18 V9 Q3 7 5 7 Z M12 7 V3 M10 3 H14 M0 12 V16 M24 12 V16 M8 11 V14 M16 11 V14 M10 17 H14"),
                Stroke = Color(root ? "White" : "#395E9B"), StrokeThickness = 1.6,
                Stretch = Stretch.Uniform, Width = 23, Height = 23, HorizontalAlignment = HorizontalAlignment.Center
            };
            var box = Card(path, root ? "#26272B" : "#EFF3FC", chosen ? Violet : root ? "#26272B" : "#D7E1F5", 7, 12);
            box.HorizontalAlignment = HorizontalAlignment.Center;
            return box;
        }

        Button Node(UIElement content, int index, bool slot)
        {
            bool chosen = selected == index;
            var button = ActionButton(content, () => { selected = index; DrawPanel(); },
                slot ? "White" : "#00FFFFFF", slot ? chosen ? Violet : "#DCD4ED" : "#00FFFFFF");
            button.Padding = new Thickness(2, 5, 2, 5);
            button.Margin = new Thickness(2, 0, 2, 0);
            button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            button.Tag = (slot ? "context-" : "agent-") + index;
            return button;
        }

        void DrawPanel()
        {
            panel.Children.Clear();
            if (Active == null || Active.tasks == null || drawer == "") return;
            var tasks = Active.tasks;
            if (drawer == "tasks" && selected < 0) selected = 0;
            Label("PanelTitle").Text = drawer == "cluster" ? "agent集群" : "任务详情";
            Find<ScrollViewer>("PanelScroll").ScrollToTop();
            if (drawer == "tasks") { Details(tasks); return; }
            int start = Math.Max(selected, 0) / 3 * 3;
            int count = Math.Min(3, tasks.Length - start);
            if (tasks.Length > 3) {
                var pager = new UniformGrid { Columns = 3, Margin = new Thickness(0, 6, 0, 0) };
                var prev = ActionButton("上一组", () => { selected = start - 3; DrawPanel(); });
                var next = ActionButton("下一组", () => { selected = start + 3; DrawPanel(); });
                prev.IsEnabled = start > 0;
                next.IsEnabled = start + 3 < tasks.Length;
                pager.Children.Add(prev);
                pager.Children.Add(Center((start + 1) + "–" + (start + count) + " / " + tasks.Length));
                pager.Children.Add(next);
                panel.Children.Add(pager);
            }
            var root = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
            root.Children.Add(Robot(true, selected == -1));
            var role = new StackPanel { Margin = new Thickness(10, 0, 0, 0) };
            role.Children.Add(Text("总 Agent", 15, Ink, true));
            role.Children.Add(Text("Runtime · 静态编排", 12, Muted));
            root.Children.Add(role);
            var rootButton = Node(root, -1, false);
            rootButton.Margin = new Thickness(0, 12, 0, 0);
            panel.Children.Add(rootButton);
            panel.Children.Add(Stem(20));
            var mem = new StackPanel();
            var caption = new DockPanel { Margin = new Thickness(4, 0, 4, 10) };
            var scope = Text("工作区 · 内存", 12, Muted);
            DockPanel.SetDock(scope, Dock.Right);
            caption.Children.Add(scope);
            caption.Children.Add(Text("上下文模块", 14, Violet, true));
            mem.Children.Add(caption);
            mem.Children.Add(Node(Center("协调上下文    ·    目标与计划", 13, selected == -1 ? Violet : Ink, true), -1, true));
            mem.Children.Add(Stem(13));
            var fork = new UniformGrid { Columns = count };
            var slots = new UniformGrid { Columns = count };
            var workers = new UniformGrid { Columns = count, Margin = new Thickness(11, 0, 11, 0) };
            for (int n = 0; n < count; n++) {
                int i = start + n;
                Work t = tasks[i];
                var branch = new Grid();
                var bar = new UniformGrid { Columns = 2, VerticalAlignment = VerticalAlignment.Top, Height = 1.5 };
                bar.Children.Add(new Border { Background = n == 0 ? Brushes.Transparent : Color("#B6A4DE") });
                bar.Children.Add(new Border { Background = n == count - 1 ? Brushes.Transparent : Color("#B6A4DE") });
                branch.Children.Add(bar);
                branch.Children.Add(Stem(14));
                fork.Children.Add(branch);
                var slot = new StackPanel();
                string name = t.id == "lead" ? "汇总" : Name(t).Replace("审查", "");
                slot.Children.Add(Center(name + "上下文", 13, selected == i ? Violet : Ink, true));
                slot.Children.Add(Center(t.dispatchId == null ? "未创建" : Status(t), 12, Muted));
                var context = Node(slot, i, true);
                context.ToolTip = Name(t) + " · " + t.account;
                slots.Children.Add(context);
                var worker = new StackPanel();
                worker.Children.Add(Stem(24));
                var icon = new StackPanel();
                icon.Children.Add(Robot(false, selected == i));
                icon.Children.Add(Center("Worker " + (i + 1), 13, Ink, true));
                icon.Children.Add(Center(Name(t), 12, Muted));
                icon.Children.Add(Center(t.account + " · " + Status(t), 12, t.status == "completed" ? "#167658" : Muted));
                worker.Children.Add(Node(icon, i, false));
                workers.Children.Add(worker);
            }
            mem.Children.Add(fork);
            mem.Children.Add(slots);
            var module = Card(mem, "#F8F6FE", "#CEBFEF", 10, 12);
            module.Padding = new Thickness(10, 12, 10, 10);
            panel.Children.Add(module);
            panel.Children.Add(workers);
            panel.Children.Add(new Separator { Margin = new Thickness(0, 10, 0, 12) });
            if (selected < 0) {
                Field("协调上下文", Active.goal);
                Field("运行 ID", Active.runId ?? "等待预检");
                Field("调度方式", "Runtime 按依赖派发，每个 Worker 仅接收自身要求与直接上游报告。");
            } else {
                var t = tasks[selected];
                Field(Name(t) + "上下文     ·     " + t.account, t.dispatchId == null ? "尚未派发，没有执行上下文。" : t.prompt);
                Field("已传入报告", t.inputs == null || t.inputs.Length == 0 ? "无" : String.Join("、", t.inputs.Select(x => x.id)));
                panel.Children.Add(ActionButton("查看任务详情    ›", () => Toggle("tasks"), "White", Line));
            }
        }

        void Field(string title, string value)
        {
            panel.Children.Add(Text(title, 14, Ink, true));
            var body = new TextBox { Text = value, FontSize = 13, IsReadOnly = true, BorderThickness = new Thickness(0),
                TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 14), Foreground = Color("#505057") };
            panel.Children.Add(body);
        }

        void Details(Work[] tasks)
        {
            var chooser = new ComboBox { ItemsSource = tasks.Select(Name).ToList(), SelectedIndex = selected,
                Margin = new Thickness(0, 12, 0, 12), Padding = new Thickness(6) };
            chooser.SelectionChanged += delegate { if (chooser.SelectedIndex >= 0) { selected = chooser.SelectedIndex; DrawPanel(); } };
            panel.Children.Add(chooser);
            var task = tasks[selected];
            Field("执行者", task.agent + "  ·  " + task.account + "  ·  " + Status(task));
            Field("派发 ID", task.dispatchId ?? "未派发");
            Field("任务要求", task.prompt);
            Field("直接依赖", task.dependsOn.Length == 0 ? "无" : String.Join("、", task.dependsOn));
            if (task.blockedBy != null) Field("受阻于", String.Join("、", task.blockedBy));
            if (task.error != null) Field("执行异常", task.error);
            Field("交付报告", task.output ?? "暂无报告");
            if (task.inputs == null) return;
            foreach (var entry in task.inputs) {
                var source = tasks.First(x => x.id == entry.id);
                Field("输入报告 · " + source.id, entry.dispatchId + "\n" + (source.output ?? "本轮结束后可查看"));
            }
        }
    }
}
