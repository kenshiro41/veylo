import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { Brand } from "@/ui/components.client";
import loadingStyles from "@/ui/loading.module.css";

interface ErrorBoundaryProps {
  children?: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class AppErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(cause: unknown, _info: ErrorInfo) {
    reportFrontendException(cause, {
      category: "react_boundary",
      operation: "react_render",
      errorCode: "REACT_ERROR_BOUNDARY",
      handled: false,
      mechanismType: "react_error_boundary",
    });
  }

  private handleReset = () => {
    this.setState({ hasError: false });
    if (this.props.onReset) {
      this.props.onReset();
      return;
    }
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className={loadingStyles.loading} role="alert">
        <Brand />
        <span>画面の表示中に問題が発生しました。再読み込みして再開してください。</span>
        <button type="button" className="text-button" onClick={this.handleReset}>
          再読み込み
        </button>
      </div>
    );
  }
}
