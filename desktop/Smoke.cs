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

    static void Wait(Func<bool> ready)
    {
        var time = Stopwatch.StartNew();
        do {
            var frame = new DispatcherFrame();
            Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(() => frame.Continue = false));
            Dispatcher.PushFrame(frame);
            if (ready()) return;
            Thread.Sleep(20);
        } while (time.ElapsedMilliseconds < 8000);
        throw new Exception("Timeout: " + client.Find<TextBlock>("Error").Text);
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

    static void Capture()
    {
        var view = (FrameworkElement)client.Window.Content;
        var image = new RenderTargetBitmap((int)view.ActualWidth, (int)view.ActualHeight, 96, 96, PixelFormats.Pbgra32);
        image.Render(view);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(image));
        using (var file = File.Create("dist/desktop-preview.png")) encoder.Save(file);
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
            Click(Node(panel, "context-2"));
            Wait(() => Node(panel, "agent-2") != null);
            Check(panel.Children.OfType<TextBox>().Any(t => t.Text.Contains("architecture、testing")), "context inputs");
            Capture();
            Click(Node(panel, "agent-1"));
            Click(client.Find<Button>("Tasks"));
            Check(panel.Children.OfType<TextBox>().Any(t => t.Text.Contains("testing (beta)")), "report details");
            var input = client.Find<TextBox>("Input");
            input.Text = "保留这份草稿";
            Click(client.Find<Button>("NewChat"));
            Check(input.Text == "", "isolated drafts");
            client.Find<ComboBox>("Accounts").SelectedIndex = 1;
            input.Text = "中文测试";
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.sessions.Length == 2 && client.state.busy == null);
            Check(client.state.session.account == "beta" && client.state.session.messages.Last().text.Contains("中文测试"), "chat");
            Click((Button)client.Find<StackPanel>("History").Children[1]);
            Wait(() => client.state.session.id == first.id);
            Check(input.Text == "保留这份草稿", "restore draft");
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.session.messages.Length == 2 && client.state.busy == null);
            Click(client.Find<Button>("NewRun"));
            input.Text = "新协作";
            Click(client.Find<Button>("Send"));
            Wait(() => client.state.sessions.Length == 3);
            var lastId = client.state.session.id;
            var owner = client.state.instance;
            client.Window.Close();
            client = new Client(args[0], Environment.CurrentDirectory, false, null, args[1]);
            client.Window.ShowInTaskbar = false;
            client.Window.ShowActivated = false;
            client.Window.WindowStartupLocation = WindowStartupLocation.Manual;
            client.Window.Left = -6000;
            client.Window.Show();
            Wait(() => client.state != null && client.state.busy == null);
            Check(client.state.instance == owner && client.state.session.id == lastId, "reconnect to original run");
            Check(client.state.session.tasks[2].inputs.Length == 2, "handoff");
            Console.WriteLine("WPF smoke passed: shared host, tree, contexts, report, chat, drafts, follow-up, close and reconnect.");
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
