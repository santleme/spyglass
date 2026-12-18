"""Run the engine on this machine: python -m spyglass_engine INPUT --objects a,b --output DIR"""

import argparse
import json
import sys

from .frames import InputError
from .pipeline import annotate


def main():
    parser = argparse.ArgumentParser(prog="spyglass_engine", description=__doc__)
    parser.add_argument("inputs", nargs="+")
    parser.add_argument("--objects", required=True, help="comma separated concepts")
    parser.add_argument("--output", required=True)
    parser.add_argument("--format", default="coco", choices=["coco", "yolo", "yolo-seg"])
    parser.add_argument("--frames", type=int, default=500)
    parser.add_argument("--interval", type=float, help="seconds between video frames")
    parser.add_argument("--dedup", type=float, help="drop video frames closer than this grey-level difference, e.g. 2")
    args = parser.parse_args()
    from .model import Sam3

    try:
        report = annotate(args.inputs, args.objects.split(","), args.output, Sam3(), args.format,
                          args.frames, args.interval, args.dedup,
                          contrast=({"class": args.experimental_contrast}
                                    if args.experimental_contrast else None))
    except InputError as error:
        print(json.dumps({"error": str(error)}), file=sys.stdout)
        return 2
    print(json.dumps(report, indent=2))
    return 1 if report["failures"] else 0


if __name__ == "__main__":
    sys.exit(main())
