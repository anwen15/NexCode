using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Threading;

namespace NexCode
{
    // JSON names match the DTOs emitted by src/desktop.js. No JavaScript runs in the window.
    public class State
    {
        public string project, instance, busy;
        public int revision, policyVersion;
        public bool live;
        public string[] accounts;
        public Work[] plan;
        public Session[] sessions;
        public Session session;
    }

    public class Session
    {
        public string id, title, status, kind, runId, goal, finalId, account, turnStatus;
        public int eventSequence;
        public Work[] tasks;
        public Message[] messages;
    }

    public class Work
    {
        public string id, agent, account, prompt, status, dispatchId, output, error;
        public string[] dependsOn, blockedBy;
        public Source[] inputs;
    }

    public class Source { public string id, dispatchId; }
    public class Message { public string role, text; }
    public class Reply { public State state; public string accepted, error, fatal; }

    sealed class Runtime : IDisposable
    {
        readonly Process child = new Process();
        readonly StreamWriter writer;
        readonly JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
        bool closing;

        public Runtime(string home, string project, bool live, string plan, Dispatcher dispatcher, Action<Reply> receive, string testHome)
        {
            string dir = Path.Combine(home, "runtime");
            string arguments = "\"" + Path.Combine(dir, "src", "desktop.js") + "\"";
            if (live) arguments += " --live";
            if (plan != null) arguments += " --plan \"" + Path.GetFullPath(plan) + "\"";
            var info = new ProcessStartInfo(Path.Combine(dir, "node.exe"), arguments) {
                WorkingDirectory = project, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false)
            };
            info.EnvironmentVariables.Remove("NODE_OPTIONS");
            info.EnvironmentVariables.Remove("NODE_PATH");
            if (!live && testHome != null) info.EnvironmentVariables["USERPROFILE"] = info.EnvironmentVariables["HOME"] = testHome;
            child.StartInfo = info;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (closing || dispatcher.HasShutdownStarted) return;
                dispatcher.BeginInvoke(new Action(delegate {
                    if (closing) return;
                    if (e.Data == null) { receive(new Reply { fatal = "本地 Runtime 已退出，请重新打开客户端。" }); return; }
                    Reply reply;
                    try { reply = serializer.Deserialize<Reply>(e.Data); }
                    catch (Exception ex) { reply = new Reply { fatal = "运行记录解析失败：" + ex.Message }; }
                    receive(reply);
                }));
            };
            child.Start();
            writer = new StreamWriter(child.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
            child.BeginErrorReadLine(); // Drain CLI diagnostics without copying them into the chat.
            child.BeginOutputReadLine();
        }

        public void Send(object message)
        {
            writer.WriteLine(serializer.Serialize(message));
        }

        public void Dispose()
        {
            closing = true;
            try { writer.Close(); } catch (IOException) { }
            child.Dispose();
        }
    }
}
