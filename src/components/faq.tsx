const QUESTIONS = [
  ["What can I send?", "Images (jpg, png, webp, bmp), videos up to 2 hours (mp4, mov, mkv, webm, avi), a folder, or a direct link to a media file. Web pages such as YouTube are not supported."],
  ["How big can a job be?", "Up to 200 files, 2 GB, 2,000 images and 10 kinds of object. Each account can run four jobs at a time."],
  ["Can I trust the labels?", "Check them before training. SAM 3 can miss things, and finding nothing does not prove an object is absent. Spyglass has no benchmark score of its own yet."],
  ["Does it follow objects through a video?", "Not yet. Each frame is labeled on its own."],
  ["What happens to my files?", "They go to private storage and are processed on rented GPUs. Inputs are deleted after processing, and results about 24 hours after the job ends. They are not used to train models."],
  ["Can I send medical video?", "Do not upload patient information or anything you are not allowed to share. Spyglass claims no compliance certification."],
];

export function Faq() {
  return (
    <section className="wrap faq" id="faq">
      <h2>Questions</h2>
      <div>
        {QUESTIONS.map(([question, answer]) => (
          <details key={question}>
            <summary>{question}</summary>
            <p>{answer}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
